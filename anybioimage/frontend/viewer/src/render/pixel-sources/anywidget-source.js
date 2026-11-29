/**
 * AnywidgetPixelSource — implements Viv's PixelSource interface by requesting
 * chunks from Python over the anywidget message channel.
 *
 * Protocol:
 *   JS → Py : { kind: "chunks", client, seq, priority, tiles: [TILE, ...] } via a shared
 *             BridgeClient (see bridge-client.js), or a single { kind: "chunk", ...TILE }
 *             when no client is given. TILE = { requestId, level, t, c, z, tx, ty, tileSize }
 *   Py → JS : { kind: "chunk", requestId, ok, w, h, dtype } + buffers[0] (raw bytes)
 *             or { kind: "chunk", requestId, ok: false, stale: true } for a tile of a
 *             step the kernel saw superseded.
 *
 * Dtype strings from Python (numpy) are one of: "uint8", "uint16", "uint32", "float32".
 * Viv expects "Uint8" | "Uint16" | "Uint32" | "Float32" in its PixelSource `dtype`.
 *
 * Caching:
 *   - JS-side LRU tile cache: completed responses served instantly.
 *   - In-flight deduplication: same tile requested while in-flight → second
 *     caller piggybacks on the first Python round-trip.
 */
import { trace } from '../../util/perf.js';

const DTYPE_TO_VIV = {
  uint8: 'Uint8', uint16: 'Uint16', uint32: 'Uint32', float32: 'Float32',
};

const VIV_TO_ARRAY = {
  Uint8: Uint8Array, Uint16: Uint16Array, Uint32: Uint32Array, Float32: Float32Array,
};

let _nextRequestId = 1;

/**
 * anywidget delivers buffers as ArrayBuffer or DataView depending on the
 * transport. Build a typed-array view of the correct length in either case.
 * DataViews from anywidget/Jupyter can start at an arbitrary byteOffset —
 * constructing a typed array directly over a misaligned offset throws
 * RangeError, so we copy (via ArrayBuffer#slice) whenever the offset or
 * length isn't a multiple of the element size.
 */
function toTypedArray(buf, Ctor) {
  if (!buf) return new Ctor(0);
  if (buf instanceof ArrayBuffer) {
    return new Ctor(buf, 0, buf.byteLength / Ctor.BYTES_PER_ELEMENT);
  }
  // ArrayBuffer view (DataView or TypedArray).
  const backing = buf.buffer;
  const offset = buf.byteOffset | 0;
  const bytes = buf.byteLength | 0;
  const bpe = Ctor.BYTES_PER_ELEMENT;
  if (offset % bpe !== 0 || bytes % bpe !== 0) {
    return new Ctor(backing.slice(offset, offset + bytes - (bytes % bpe)));
  }
  return new Ctor(backing, offset, bytes / bpe);
}

/** True when this runtime can inflate tiles the kernel compressed. */
export const CAN_INFLATE = typeof DecompressionStream !== 'undefined';

/**
 * Decode a tile sent with enc "zs": zlib-deflated after a byte shuffle (all
 * first bytes of every element, then all second bytes, ...).
 */
async function inflateShuffled(buf, Ctor) {
  const bytes = buf instanceof ArrayBuffer
    ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const shuffled = new Uint8Array(await new Response(stream).arrayBuffer());
  const k = Ctor.BYTES_PER_ELEMENT;
  if (k === 1) return new Ctor(shuffled.buffer);
  const n = Math.floor(shuffled.length / k);
  const out = new Uint8Array(n * k);
  for (let j = 0; j < k; j++) {
    const plane = shuffled.subarray(j * n, (j + 1) * n);
    for (let i = 0, o = j; i < n; i++, o += k) out[o] = plane[i];
  }
  return new Ctor(out.buffer);
}

/**
 * Build a string cache key for a tile request.
 * Format: "t:c:z:level:tx:ty:tile"
 */
function tileKey(t, c, z, level, tx, ty, tile) {
  return `${t}:${c}:${z}:${level}:${tx}:${ty}:${tile}`;
}

export class AnywidgetPixelSource {
  constructor(model, {
    shape, dtype, tileSize = 512, level = 0, labels, cacheSize = 128, client = null,
  }) {
    this._model = model;
    this._client = client;
    // requestId → the tile message, kept so a stale reply can be asked again.
    this._reqMsg = new Map();
    this._level = level;
    this._tileSize = tileSize;
    this._dtype = dtype;
    this._shape = shape;
    this._labels = labels || ['t', 'c', 'z', 'y', 'x'];
    // Per-level tile cache cap; Task 10 divides one shared budget across levels.
    this._cacheSize = cacheSize;
    this._pending = new Map();

    // Deck.gl calls getTile once per visible tile per frame — often dozens at
    // once on fit-to-screen. setTimeout(0) coalesces them into one microtask
    // burst so Python can dedupe cache hits in a tight loop. We use setTimeout
    // instead of requestAnimationFrame so background-tab throttling doesn't
    // stall pending requests indefinitely.
    this._pendingBatch = [];
    this._flushTimer = null;

    // JS-side LRU tile cache — Map<key, {data, width, height}>. Insertion
    // order = LRU; touch on hit by delete+re-insert.
    this._tileCache = new Map();

    // In-flight deduplication: maps cacheKey → array of {resolve, reject}
    // waiters. A second getTile for a key already in-flight joins the
    // waiter list instead of sending a duplicate request to Python.
    this._inFlight = new Map();

    // Maps requestId → cacheKey so the listener can cache even after an
    // aborted caller has rejected — the Python reply still arrives and
    // populates the cache for the next caller.
    this._reqToKey = new Map();

    this._listener = (content, buffers) => {
      if (!content || content.kind !== 'chunk') return;
      const cacheKey = this._reqToKey.get(content.requestId);
      const entry = this._pending.get(content.requestId);
      // Every level of the pyramid hears every reply; only the level that
      // asked may act on it (and pay for inflating it).
      if (cacheKey === undefined && !entry) return;
      const sentMsg = this._reqMsg.get(content.requestId);
      this._reqMsg.delete(content.requestId);

      if (!content.ok && content.stale && cacheKey) {
        // The kernel skipped this tile because we moved on. If something still
        // waits for it (the user stepped onto a plane that was being
        // prefetched), ask again as a visible tile; otherwise forget it.
        this._pending.delete(content.requestId);
        this._reqToKey.delete(content.requestId);
        const waiters = this._inFlight.get(cacheKey) || [];
        if (this._client && sentMsg && (entry || waiters.length)) {
          const requestId = _nextRequestId++;
          this._reqToKey.set(requestId, cacheKey);
          if (entry) this._pending.set(requestId, entry);
          const msg = { ...sentMsg, requestId };
          this._reqMsg.set(requestId, msg);
          this._client.send(msg, 0);
        } else {
          this._inFlight.delete(cacheKey);
        }
        return;
      }

      if (entry) this._pending.delete(content.requestId);
      if (cacheKey) this._reqToKey.delete(content.requestId);

      const fail = (err) => {
        // Reject the original entry and every dedup waiter.
        if (entry) entry.reject(err);
        if (cacheKey) {
          const waiters = this._inFlight.get(cacheKey);
          if (waiters) {
            this._inFlight.delete(cacheKey);
            for (const w of waiters) w.reject(err);
          }
        }
      };
      if (!content.ok) {
        fail(new Error(content.error || 'chunk fetch failed'));
        return;
      }

      // Success: build tile, cache it, resolve all waiters. Honor the reply's
      // own dtype — Python may coerce the array (e.g. float64 → float32)
      // independently of the `dtype` this source was constructed with.
      const Ctor = VIV_TO_ARRAY[AnywidgetPixelSource.dtypeFromPython(content.dtype)]
        || VIV_TO_ARRAY[this._dtype] || Uint8Array;
      const finish = (data) => {
        const tile = { data, width: content.w, height: content.h };
        if (cacheKey) {
          this._tileCache.delete(cacheKey);   // re-insert at end (LRU touch)
          this._tileCache.set(cacheKey, tile);
          if (this._tileCache.size > this._cacheSize) {
            this._tileCache.delete(this._tileCache.keys().next().value);
          }
          // Resolve all dedup waiters for this key.
          const waiters = this._inFlight.get(cacheKey);
          if (waiters) {
            this._inFlight.delete(cacheKey);
            for (const w of waiters) w.resolve(tile);
          }
        }
        if (entry) entry.resolve(tile);
      };

      const buf = buffers && buffers[0];
      if (content.enc === 'zs') {
        inflateShuffled(buf, Ctor).then((data) => {
          if (!this._destroyed) { finish(data); return; }
          const e = new Error('pixel source destroyed');
          e.name = 'AbortError';
          fail(e);
        }, fail);
      } else {
        finish(toTypedArray(buf, Ctor));
      }
    };
    model.on('msg:custom', this._listener);
  }

  destroy() {
    this._destroyed = true;
    this._model.off('msg:custom', this._listener);
    const destroyErr = new Error('pixel source destroyed');
    destroyErr.name = 'AbortError';
    for (const entry of this._pending.values()) {
      entry.reject(destroyErr);
    }
    this._pending.clear();
    this._reqToKey.clear();
    this._reqMsg.clear();
    if (this._client) this._client.destroy();
    for (const waiters of this._inFlight.values()) {
      for (const w of waiters) w.reject(destroyErr);
    }
    this._inFlight.clear();
    if (this._flushTimer !== null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    this._pendingBatch = [];
    this._tileCache.clear();
  }

  get shape() { return this._shape; }
  get labels() { return this._labels; }
  get tileSize() { return this._tileSize; }
  get dtype() { return this._dtype; }
  get level() { return this._level; }
  get cacheSize() { return this._cacheSize; }

  /** Extent along a named axis; 1 when the source has no such axis. */
  dim(axis) {
    const i = this._labels.indexOf(axis);
    return i < 0 ? 1 : this._shape[i];
  }

  _flush() {
    this._flushTimer = null;
    const batch = this._pendingBatch.splice(0);
    for (const msg of batch) this._model.send(msg);
  }

  async getTile(args) {
    // trace() wraps the whole promise including the wait for Python's reply.
    // Label used by integration perf tests [spec §3].
    return trace('pixelSource:getTile', () => this._getTile(args));
  }

  async _getTile({ x, y, selection, signal }) {
    const t = selection.t | 0;
    const c = selection.c | 0;
    const z = selection.z | 0;
    const key = tileKey(t, c, z, this._level, x | 0, y | 0, this._tileSize);
    const client = this._client;
    if (client) client.visible(this, x | 0, y | 0, { t, c, z });

    // Cache hit: serve immediately, no Python round-trip.
    const cached = this._tileCache.get(key);
    if (cached) {
      this._tileCache.delete(key);
      this._tileCache.set(key, cached);
      return cached;
    }
    if (!client) return this._request(key, { x, y, t, c, z, signal });
    const seq = client.begin();
    try {
      return await this._request(key, { x, y, t, c, z, signal });
    } finally {
      client.end(seq);
    }
  }

  _tileMsg(requestId, { x, y, t, c, z }) {
    return {
      requestId, t, c, z, level: this._level, tx: x | 0, ty: y | 0, tileSize: this._tileSize,
    };
  }

  /**
   * Ask the kernel for a tile nobody waits for yet (neighbour-plane prefetch).
   * The reply lands in the tile cache. Returns false when the tile is already
   * cached or in flight.
   */
  prefetch(x, y, selection) {
    if (!this._client) return false;
    const t = selection.t | 0;
    const c = selection.c | 0;
    const z = selection.z | 0;
    const key = tileKey(t, c, z, this._level, x | 0, y | 0, this._tileSize);
    if (this._tileCache.has(key) || this._inFlight.has(key)) return false;
    this._inFlight.set(key, []);
    const requestId = _nextRequestId++;
    this._reqToKey.set(requestId, key);
    const msg = this._tileMsg(requestId, { x, y, t, c, z });
    this._reqMsg.set(requestId, msg);
    this._client.send(msg, 1);
    return true;
  }

  _request(key, { x, y, t, c, z, signal }) {
    // In-flight: join the existing request rather than duplicating it.
    const inFlightWaiters = this._inFlight.get(key);
    if (inFlightWaiters) {
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          // Remove from waiter list; the original request continues in Python.
          const waiters = this._inFlight.get(key);
          if (waiters) {
            const idx = waiters.findIndex((w) => w.resolve === resolve);
            if (idx !== -1) waiters.splice(idx, 1);
          }
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        };
        const waiter = { resolve, reject };
        inFlightWaiters.push(waiter);
        if (signal) {
          if (signal.aborted) { onAbort(); return; }
          signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }

    // New in-flight request — register dedup waiter list before sending.
    this._inFlight.set(key, []);

    const requestId = _nextRequestId++;
    // Register requestId → cacheKey BEFORE any abort path so the listener can
    // cache the response even if the caller aborts before Python replies.
    this._reqToKey.set(requestId, key);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this._pending.delete(requestId);
        // Leave _reqToKey + _inFlight so the response is still cached on arrival.
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      };
      if (signal) {
        if (signal.aborted) { this._reqToKey.delete(requestId); this._inFlight.delete(key); return onAbort(); }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this._pending.set(requestId, {
        resolve: (val) => { if (signal) signal.removeEventListener('abort', onAbort); resolve(val); },
        reject: (err) => { if (signal) signal.removeEventListener('abort', onAbort); reject(err); },
      });
      const msg = this._tileMsg(requestId, { x, y, t, c, z });
      if (this._client) {
        this._reqMsg.set(requestId, msg);
        this._client.send(msg, 0);
        return;
      }
      this._pendingBatch.push({ kind: 'chunk', ...msg });
      if (this._flushTimer === null) {
        this._flushTimer = setTimeout(() => this._flush(), 0);
      }
    });
  }

  onTileError(err) {
    if (err && (err.name === 'AbortError' || err.message === 'aborted')) return;
    throw err;
  }

  async getRaster({ selection, signal }) {
    const yi = this._labels.indexOf('y');
    const xi = this._labels.indexOf('x');
    if (yi < 0 || xi < 0) {
      throw new Error('AnywidgetPixelSource: labels must contain y and x');
    }
    const yLen = this._shape[yi];
    const xLen = this._shape[xi];
    const w = xLen; const h = yLen;
    const Ctor = VIV_TO_ARRAY[this._dtype] || Uint8Array;
    const out = new Ctor(w * h);
    const tile = this._tileSize;
    const tilesX = Math.ceil(w / tile);
    const tilesY = Math.ceil(h / tile);
    const jobs = [];
    for (let ty = 0; ty < tilesY; ty++) {
      for (let tx = 0; tx < tilesX; tx++) {
        jobs.push(this.getTile({ x: tx, y: ty, selection, signal }).then((t) => {
          const x0 = tx * tile;
          const y0 = ty * tile;
          for (let row = 0; row < t.height; row++) {
            out.set(t.data.subarray(row * t.width, (row + 1) * t.width),
                    (y0 + row) * w + x0);
          }
        }));
      }
    }
    await Promise.all(jobs);
    return { data: out, width: w, height: h };
  }

  static dtypeFromPython(pythonDtype) {
    return DTYPE_TO_VIV[pythonDtype] || 'Uint16';
  }
}
