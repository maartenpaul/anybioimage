import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BridgeClient } from './bridge-client.js';
import { AnywidgetPixelSource } from './anywidget-source.js';

function mockModel() {
  const listeners = new Set();
  const model = {
    sent: [],
    send: (msg) => { model.sent.push(msg); },
    on: (name, cb) => { if (name === 'msg:custom') listeners.add(cb); },
    off: (name, cb) => { listeners.delete(cb); },
    reply: (requestId, extra = {}) => {
      const content = { kind: 'chunk', requestId, ok: true, w: 2, h: 2, dtype: 'uint16', ...extra };
      const buffers = content.ok ? [new Uint16Array([1, 2, 3, 4]).buffer] : [];
      for (const cb of [...listeners]) cb(content, buffers);
    },
    replyAll: (msg) => { for (const t of msg.tiles) model.reply(t.requestId); },
  };
  return model;
}

// 6 timepoints, 1 channel, 4 z, 2x2 tiles of 512.
const SHAPE = [6, 1, 4, 1024, 1024];

function setup() {
  const model = mockModel();
  const client = new BridgeClient(model);
  const src = new AnywidgetPixelSource(model, { shape: SHAPE, dtype: 'Uint16', tileSize: 512, client });
  const get = (x, y, t, z = 0, signal) => src.getTile({ x, y, selection: { t, c: 0, z }, signal });
  return { model, client, src, get };
}

const flush = () => vi.advanceTimersByTimeAsync(100);

describe('BridgeClient', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('sends the tiles of one tick as a single batched message', async () => {
    const { model, get } = setup();
    const ps = [get(0, 0, 0), get(1, 0, 0), get(0, 1, 0), get(1, 1, 0)];
    await vi.advanceTimersByTimeAsync(0);
    expect(model.sent).toHaveLength(1);
    const msg = model.sent[0];
    expect(msg.kind).toBe('chunks');
    expect(msg.priority).toBe(0);
    expect(msg.seq).toBe(1);
    expect(typeof msg.client).toBe('string');
    expect(msg.tiles.map((t) => [t.tx, t.ty, t.t])).toEqual([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]]);
    model.replyAll(msg);
    const tiles = await Promise.all(ps);
    expect(Array.from(tiles[0].data)).toEqual([1, 2, 3, 4]);
  });

  it('bumps seq when t or z changes, not when only the tile changes', async () => {
    const { model, get } = setup();
    get(0, 0, 0).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    get(1, 0, 0).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    get(0, 0, 3).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    get(0, 0, 3, 2).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(model.sent.filter((m) => m.priority === 0).map((m) => m.seq)).toEqual([1, 1, 2, 3]);
  });

  it('prefetches the neighbour planes on the axis that moved once the step has settled', async () => {
    const { model, get } = setup();
    const p0 = [get(0, 0, 0), get(1, 0, 0)];
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await Promise.all(p0);
    await flush();
    model.sent.length = 0;                     // drop the first step and its prefetch

    const p = [get(0, 0, 3), get(1, 0, 3)];
    await vi.advanceTimersByTimeAsync(0);
    expect(model.sent).toHaveLength(1);        // visible batch only; prefetch waits for the replies
    model.replyAll(model.sent[0]);
    await Promise.all(p);
    await flush();
    expect(model.sent).toHaveLength(2);
    const pre = model.sent[1];
    expect(pre.priority).toBe(1);
    expect(pre.seq).toBe(model.sent[0].seq);
    expect(pre.tiles.map((t) => [t.tx, t.ty, t.t, t.z]).sort()).toEqual(
      [[0, 0, 2, 0], [0, 0, 4, 0], [1, 0, 2, 0], [1, 0, 4, 0]]);
  });

  it('prefetches along z after a z move, and never outside the axis range', async () => {
    const { model, get } = setup();
    const a = get(0, 0, 5, 0);
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await a;
    await flush();
    model.sent.length = 0;
    const b = get(0, 0, 5, 3);                 // z moved to the last plane
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await b;
    await flush();
    expect(model.sent[1].tiles.map((t) => [t.t, t.z])).toEqual([[5, 2]]);
  });

  it('first step of an image prefetches forward in time', async () => {
    const { model, get } = setup();
    const a = get(0, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await a;
    await flush();
    expect(model.sent[1].priority).toBe(1);
    expect(model.sent[1].tiles.map((t) => [t.t, t.z])).toEqual([[1, 0]]);
  });

  it('a prefetched tile is served from cache without another message', async () => {
    const { model, get } = setup();
    const a = get(0, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await a;
    await flush();
    model.replyAll(model.sent[1]);             // prefetch of t=1 arrives
    const n = model.sent.length;
    const tile = await get(0, 0, 1);
    expect(tile.width).toBe(2);
    await vi.advanceTimersByTimeAsync(0);
    expect(model.sent.filter((m) => m.priority === 0)).toHaveLength(1);   // no visible request for t=1
    expect(model.sent.length).toBeGreaterThanOrEqual(n);
  });

  it('a stale reply rejects with AbortError when nobody waits, and is not cached', async () => {
    const { model, get } = setup();
    const ac = new AbortController();
    const p = get(0, 0, 0, 0, ac.signal);
    p.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const rid = model.sent[0].tiles[0].requestId;
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    model.reply(rid, { ok: false, stale: true });
    await flush();
    const before = model.sent.filter((m) => m.priority === 0).length;
    get(0, 0, 0).catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(model.sent.filter((m) => m.priority === 0).length).toBe(before + 1);
  });

  it('a stale reply for a tile that is still wanted is requested again', async () => {
    const { model, get } = setup();
    const a = get(0, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    model.replyAll(model.sent[0]);
    await a;
    await flush();
    const pre = model.sent[1];                  // prefetch of t=1 is in flight
    const wanted = get(0, 0, 1);                // user steps to t=1: joins the in-flight prefetch
    await vi.advanceTimersByTimeAsync(0);
    model.reply(pre.tiles[0].requestId, { ok: false, stale: true });
    await vi.advanceTimersByTimeAsync(0);
    const again = model.sent[model.sent.length - 1];
    expect(again.priority).toBe(0);
    expect(again.tiles.map((t) => [t.tx, t.ty, t.t])).toEqual([[0, 0, 1]]);
    model.replyAll(again);
    expect((await wanted).width).toBe(2);
  });

  it('destroy stops timers and rejects pending requests', async () => {
    const { model, src, get } = setup();
    const p = get(0, 0, 0);
    p.catch(() => {});
    src.destroy();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    expect(model.sent).toHaveLength(0);
  });
});

describe('compressed tiles', () => {
  // Real timers: DecompressionStream resolves on the event loop, not on fake timers.
  async function zs(typed) {
    const { deflateSync } = await import('node:zlib');
    const bytes = new Uint8Array(typed.buffer);
    const k = typed.BYTES_PER_ELEMENT;
    const n = typed.length;
    const shuffled = new Uint8Array(bytes.length);
    for (let i = 0; i < n; i++) for (let j = 0; j < k; j++) shuffled[j * n + i] = bytes[i * k + j];
    const out = deflateSync(shuffled);
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength);
  }

  function rawModel() {
    const listeners = new Set();
    const model = {
      sent: [],
      send: (m) => model.sent.push(m),
      on: (n, cb) => listeners.add(cb),
      off: (n, cb) => listeners.delete(cb),
      emit: (content, buffers) => { for (const cb of [...listeners]) cb(content, buffers); },
    };
    return model;
  }

  it('asks for deflate and decodes a shuffled, deflated uint16 tile', async () => {
    const model = rawModel();
    const client = new BridgeClient(model);
    const src = new AnywidgetPixelSource(model, { shape: SHAPE, dtype: 'Uint16', tileSize: 512, client });
    const p = src.getTile({ x: 0, y: 0, selection: { t: 0, c: 0, z: 0 } });
    await new Promise((r) => setTimeout(r, 5));
    expect(model.sent[0].deflate).toBe(true);
    const pixels = new Uint16Array([1, 258, 65535, 4]);
    model.emit({ kind: 'chunk', requestId: model.sent[0].tiles[0].requestId, ok: true, w: 2, h: 2,
      dtype: 'uint16', enc: 'zs' }, [await zs(pixels)]);
    const tile = await p;
    expect(tile.data).toBeInstanceOf(Uint16Array);
    expect(Array.from(tile.data)).toEqual([1, 258, 65535, 4]);
    src.destroy();
  });

  it('decodes float32 and uint8 tiles', async () => {
    for (const [dtype, vivDtype, pixels] of [
      ['float32', 'Float32', new Float32Array([0.5, -2, 1e6, 3])],
      ['uint8', 'Uint8', new Uint8Array([0, 7, 255, 9])],
    ]) {
      const model = rawModel();
      const client = new BridgeClient(model);
      const src = new AnywidgetPixelSource(model, { shape: SHAPE, dtype: vivDtype, tileSize: 512, client });
      const p = src.getTile({ x: 0, y: 0, selection: { t: 0, c: 0, z: 0 } });
      await new Promise((r) => setTimeout(r, 5));
      model.emit({ kind: 'chunk', requestId: model.sent[0].tiles[0].requestId, ok: true, w: 2, h: 2,
        dtype, enc: 'zs' }, [await zs(pixels)]);
      expect(Array.from((await p).data)).toEqual(Array.from(pixels));
      src.destroy();
    }
  });

  it('a corrupt compressed tile rejects instead of hanging', async () => {
    const model = rawModel();
    const client = new BridgeClient(model);
    const src = new AnywidgetPixelSource(model, { shape: SHAPE, dtype: 'Uint16', tileSize: 512, client });
    const p = src.getTile({ x: 0, y: 0, selection: { t: 0, c: 0, z: 0 } });
    await new Promise((r) => setTimeout(r, 5));
    model.emit({ kind: 'chunk', requestId: model.sent[0].tiles[0].requestId, ok: true, w: 2, h: 2,
      dtype: 'uint16', enc: 'zs' }, [new Uint8Array([1, 2, 3, 4, 5]).buffer]);
    await expect(p).rejects.toThrow();
    src.destroy();
  });
});
