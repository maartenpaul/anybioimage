// anybioimage/frontend/viewer/src/render/pixel-sources/bridge-client.js
/**
 * BridgeClient — what the per-level AnywidgetPixelSources of one image share:
 *
 *  - Batching: every tile asked for in one tick goes to the kernel as a single
 *    {kind: "chunks"} message. The kernel then has the whole plane queued
 *    before its first reply goes out, instead of trading requests and replies
 *    over a busy websocket.
 *  - Step tracking: `seq` counts T/Z steps. The kernel answers queued tiles of
 *    older steps as stale without reading them, so a scrub pays only for the
 *    plane it ends on.
 *  - Neighbour prefetch: once the visible tiles of a step have settled, the
 *    same tiles of the planes next to it (on the axis last moved) are asked
 *    for at low priority, so the next step is a cache hit.
 */
import { CAN_INFLATE } from './anywidget-source.js';

const PREFETCH_DELAY_MS = 20;

let _clientCount = 0;

export class BridgeClient {
  /** `gen` is the kernel's image generation (`_zarr_source.gen`), echoed in every batch. */
  constructor(model, { gen } = {}) {
    this._model = model;
    this._gen = gen;
    this.id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${++_clientCount}`;
    this.seq = 0;
    this._pos = null;            // {t, z} of the current step
    this._axis = null;           // axis of the last move: 't' | 'z'
    this._dir = 1;               // direction of the last move
    this._stepTiles = new Map(); // visible tiles of the current step
    this._outstanding = 0;       // visible requests of the current step still in flight
    this._queues = [[], []];     // pending tiles per priority
    this._flushTimer = null;
    this._prefetchTimer = null;
    this._destroyed = false;
  }

  /** Note a visible tile request (cache hit or not). Starts a new step when T or Z moved. */
  visible(source, x, y, selection) {
    const t = selection.t | 0;
    const z = selection.z | 0;
    const c = selection.c | 0;
    const pos = this._pos;
    if (!pos || pos.t !== t || pos.z !== z) {
      if (pos) {
        this._axis = pos.t !== t ? 't' : 'z';
        this._dir = (this._axis === 't' ? t - pos.t : z - pos.z) < 0 ? -1 : 1;
      }
      this._pos = { t, z };
      this.seq += 1;
      this._stepTiles.clear();
      this._outstanding = 0;
    }
    // Re-insert so the map stays ordered oldest to newest: prefetch keeps the newest.
    const tileId = `${source.level}:${c}:${x}:${y}`;
    this._stepTiles.delete(tileId);
    this._stepTiles.set(tileId, { source, x, y, c });
    this._schedulePrefetch();
  }

  /** Bracket a visible request that needs the kernel; `end` takes what `begin` returned. */
  begin() {
    this._outstanding += 1;
    return this.seq;
  }

  end(seq) {
    if (seq !== this.seq) return;      // belongs to a step we already left
    this._outstanding = Math.max(0, this._outstanding - 1);
    this._schedulePrefetch();
  }

  /** Queue one tile for the next batched message. priority 0 = visible, 1 = prefetch. */
  send(tile, priority = 0) {
    if (this._destroyed) return;
    this._queues[priority ? 1 : 0].push(tile);
    if (this._flushTimer === null) {
      // setTimeout, not requestAnimationFrame: background tabs throttle rAF.
      this._flushTimer = setTimeout(() => this._flush(), 0);
    }
  }

  _flush() {
    this._flushTimer = null;
    for (let priority = 0; priority < 2; priority++) {
      const tiles = this._queues[priority].splice(0);
      if (!tiles.length) continue;
      const msg = { kind: 'chunks', client: this.id, seq: this.seq, priority, deflate: CAN_INFLATE, tiles };
      if (this._gen !== undefined) msg.gen = this._gen;
      this._model.send(msg);
    }
  }

  _schedulePrefetch() {
    if (this._prefetchTimer !== null) {
      clearTimeout(this._prefetchTimer);
      this._prefetchTimer = null;
    }
    if (this._destroyed || this._outstanding > 0 || !this._pos) return;
    this._prefetchTimer = setTimeout(() => {
      this._prefetchTimer = null;
      this._prefetch();
    }, PREFETCH_DELAY_MS);
  }

  _prefetch() {
    if (this._destroyed || this._outstanding > 0 || !this._pos) return;
    const { t, z } = this._pos;
    // Panning and zooming on one plane piles up every tile seen. Prefetch only
    // the newest ones, and only as many per level as its tile cache can hold
    // for both neighbour planes next to the visible tiles; more would evict
    // the tiles we just fetched.
    const perSource = new Map();
    for (const tile of [...this._stepTiles.values()].reverse()) {
      const list = perSource.get(tile.source) || [];
      if (list.length < Math.max(1, Math.floor(tile.source.cacheSize / 3))) list.push(tile);
      perSource.set(tile.source, list);
    }
    const tiles = [...perSource.values()].flatMap((list) => list.reverse());
    for (const delta of [this._dir, -this._dir]) {
      for (const { source, x, y, c } of tiles) {
        const axis = this._axis || (source.dim('t') > 1 ? 't' : 'z');
        const sel = { t, c, z };
        sel[axis] += delta;
        if (sel[axis] < 0 || sel[axis] >= source.dim(axis)) continue;
        source.prefetch(x, y, sel);
      }
    }
  }

  destroy() {
    this._destroyed = true;
    if (this._flushTimer !== null) clearTimeout(this._flushTimer);
    if (this._prefetchTimer !== null) clearTimeout(this._prefetchTimer);
    this._flushTimer = null;
    this._prefetchTimer = null;
    this._queues = [[], []];
    this._stepTiles.clear();
  }
}
