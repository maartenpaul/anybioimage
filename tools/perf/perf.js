async page => {
  const CFG = __CFG__;
  const fs = null;
  await page.context().addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      if (type === 'webgl2' || type === 'webgl') attrs = Object.assign({}, attrs || {}, {preserveDrawingBuffer: true});
      return orig.call(this, type, attrs);
    };
  });
  const errors = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type()) && !/preload/.test(m.text())) errors.push(`[${m.type()}] ${m.text().slice(0, 400)}`); });
  page.on('pageerror', e => errors.push(`[pageerror] ${String(e).slice(0, 400)}`));
  const reqs = []; page.on('request', r => { if (/zarr/.test(r.url())) reqs.push(Date.now()); });
  await page.setViewportSize({width: 1400, height: 1100});
  const tNav = Date.now();
  await page.goto(CFG.url);
  await page.waitForFunction(() => { const c = [...document.querySelectorAll('*')].find(e => e.shadowRoot && e.shadowRoot.querySelector('canvas')); return !!c; }, null, {timeout: 120000});
  await page.addScriptTag({path: CFG.lib}); await page.evaluate(v => { window.__minNB = v; }, CFG.minNB || 50);
  await page.waitForFunction(() => { try { return __ab.cv() && __ab.hash()[1] > (window.__minNB || 50); } catch (e) { return false; } }, null, {timeout: 120000, polling: 100});
  const out = {name: CFG.name, firstPixelsMs: Date.now() - tNav};
  await page.evaluate(() => __ab.cv().scrollIntoView({block: 'center'}));
  // let initial render settle
  out.initialSettle = await page.evaluate(([s]) => __ab.watch(() => {}, s, s, 20000), [CFG.stable]);
  out.initial = await page.evaluate(() => ({hash: __ab.hash(), cv: {id: __ab.cv().id, cls: __ab.cv().className, w: __ab.cv().width, h: __ab.cv().height}, total: 96 * 96}));
  await page.screenshot({path: `/tmp/anybioimage-screenshots/${CFG.name}-initial.png`});
  const P = (i, vals) => page.evaluate(([i, vals, s, n, m]) => __ab.pass(i, vals, s, n, m), [i, vals, CFG.stable, CFG.noChange, CFG.max]);
  const rng = n => Array.from({length: n - 1}, (_, k) => k + 1);
  const tv = CFG.tVals || rng(CFG.T), zv = CFG.zVals || rng(CFG.Z);
  const passes = async tag => {
    if (tv.length) { out[`T_${tag}`] = await P(0, tv); out[`T_${tag}_back0`] = await P(0, [0]); }
    if (zv.length) { out[`Z_${tag}`] = await P(CFG.zIdx, zv); out[`Z_${tag}_back0`] = await P(CFG.zIdx, [0]); }
  };
  await passes('cold');
  // Jump to planes nothing has fetched or prefetched: go to T (visited), then move Z by more than one.
  if (CFG.jumps) { out.jump = []; for (const [t, z] of CFG.jumps) { await P(0, [t]); const r = await P(CFG.zIdx, [z]); r[0].t = t; out.jump.push(r[0]); await P(CFG.zIdx, [0]); await P(0, [0]); } }
  if (tv.length) { await page.evaluate(() => __ab.set(0, 1)); await page.waitForTimeout(1500); await page.screenshot({path: `/tmp/anybioimage-screenshots/${CFG.name}-t1.png`}); await page.evaluate(() => __ab.set(0, 0)); await page.waitForTimeout(1500); }
  if (zv.length) { const zz = zv[Math.floor(zv.length / 2)]; await page.evaluate(([i, v]) => __ab.set(i, v), [CFG.zIdx, zz]); await page.waitForTimeout(CFG.shotWait || 1500); await page.screenshot({path: `/tmp/anybioimage-screenshots/${CFG.name}-z${zz}.png`}); await page.evaluate(([i]) => __ab.set(i, 0), [CFG.zIdx]); await page.waitForTimeout(CFG.shotWait || 1500); }
  await passes('warm');
  if (CFG.precomputeWait) { await page.waitForTimeout(CFG.precomputeWait); await passes('afterPrecompute'); }
  // rapid scrub
  const scr = async (i, n, key) => { if (n < 2) return; const vals = []; for (let k = 1; k <= 20; k++) { const p = k % (2 * (n - 1)); vals.push(p < n ? p : 2 * (n - 1) - p); }
    const r = await page.evaluate(([i, vals, s]) => __ab.scrub(i, vals, 30, s), [i, vals, CFG.stable]); r.vals = vals; r.finalValue = vals[vals.length - 1];
    r.sliderShows = await page.evaluate(([i]) => __ab.sr().querySelectorAll('input.dim-slider')[i].value, [i]);
    // reference: step away and back slowly to the final value and compare hash
    const ref = await page.evaluate(([i, v, s, n, m]) => __ab.pass(i, [v === 0 ? 1 : 0, v], s, n, m), [i, r.finalValue, CFG.stable, CFG.noChange, CFG.max]);
    r.refHash = ref[1].hash; r.landedCorrect = r.finalHash === r.refHash; r.seq = r.seq.map(x => x[0] + ':' + (x[2])).join(' ');
    out[key] = r; await P(i, [0]); };
  await scr(0, CFG.T, 'scrubT'); await scr(CFG.zIdx, CFG.Zscrub || CFG.Z, 'scrubZ');
  // play
  if (CFG.T > 1 && await page.evaluate(() => !!__ab.sr().querySelector('button.play-btn'))) {
    const r = await page.evaluate(() => __ab.play(6000)); const ts = r.seq.map(x => x[0]); const hs = new Set(r.seq.map(x => x[1]));
    r.distinctHashes = hs.size; r.fps = +(r.nChanges / 6).toFixed(2); r.intervals = ts.slice(1).map((t, k) => t - ts[k]).join(' '); r.seq = undefined; out.play = r;
    await page.waitForTimeout(800); await P(0, [0]);
  }
  // zoom + pan
  const box = await page.evaluate(() => { const r = __ab.cv().getBoundingClientRect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; });
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  await page.mouse.move(cx, cy);
  const W = act => page.evaluate(([s, m]) => __ab.watch(() => {}, s, 1500, m), [CFG.stable, CFG.max]).then(async r => r);
  out.zoom = [];
  for (let k = 0; k < (CFG.zoomSteps || 5); k++) { const p = page.evaluate(([s, m]) => __ab.watch(() => {}, s, 1500, m), [CFG.stable, CFG.max]); await page.mouse.wheel(0, -300); const r = await p; r.zoomLabel = await page.evaluate(() => (__ab.sr().textContent.match(/Zoom: *[\d.]+%/) || [''])[0]); out.zoom.push(r); }
  await page.screenshot({path: `/tmp/anybioimage-screenshots/${CFG.name}-zoomed.png`});
  out.pan = [];
  for (let k = 0; k < 4; k++) { const p = page.evaluate(([s, m]) => __ab.watch(() => {}, s, 1500, m), [CFG.stable, CFG.max]);
    await page.mouse.move(cx, cy); await page.mouse.down(); for (let j = 1; j <= 10; j++) { await page.mouse.move(cx - j * 25, cy - j * 15); } await page.mouse.up(); out.pan.push(await p); }
  await page.screenshot({path: `/tmp/anybioimage-screenshots/${CFG.name}-panned.png`});
  // T step while zoomed in
  if (tv.length) out.T_zoomed = await P(0, tv.slice(0, 5));
  out.zarrRequests = reqs.length; out.console = [...new Set(errors)].slice(0, 40);
  return out;
}
