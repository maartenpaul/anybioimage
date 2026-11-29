window.__ab = {
  sr() { return document.querySelector('marimo-anywidget')?.shadowRoot || [...document.querySelectorAll('*')].find(e => e.shadowRoot && e.shadowRoot.querySelector('canvas'))?.shadowRoot || document; },
  cv() { return [...this.sr().querySelectorAll('canvas')].filter(c => c.clientWidth > 300).sort((a, b) => (a.id === 'deckgl-overlay' ? -1 : 1))[0]; },
  _o: null,
  hash() { const c = this.cv(); if (!this._o) { this._o = document.createElement('canvas'); this._o.width = 96; this._o.height = 96; this._g = this._o.getContext('2d', {willReadFrequently: true}); }
    const g = this._g; g.clearRect(0, 0, 96, 96); g.drawImage(c, 0, 0, 96, 96); const d = g.getImageData(0, 0, 96, 96).data; let h = 0, nb = 0;
    for (let i = 0; i < d.length; i += 4) { h = (h * 31 + d[i] * 7 + d[i+1] * 3 + d[i+2]) | 0; if (d[i] + d[i+1] + d[i+2] > 24) nb++; } return [h, nb]; },
  set(i, v) { const s = this.sr().querySelectorAll('input.dim-slider')[i]; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; setter.call(s, String(v)); s.dispatchEvent(new Event('input', {bubbles: true})); s.dispatchEvent(new Event('change', {bubbles: true})); },
  raf() { return new Promise(r => requestAnimationFrame(r)); },
  // run action(), then watch canvas until unchanged for stableMs. Latency = time of LAST change.
  async watch(action, stableMs, noChangeMs, maxMs) {
    let [prev] = this.hash(); const t0 = performance.now(); action();
    let first = null, last = null, changes = 0, minNB = 1e9, lastT = t0, frames = 0, maxGap = 0, prevFrame = t0;
    while (true) { await this.raf(); const now = performance.now(); frames++; maxGap = Math.max(maxGap, now - prevFrame); prevFrame = now;
      const [h, nb] = this.hash(); if (nb < minNB) minNB = nb;
      if (h !== prev) { prev = h; changes++; last = now - t0; if (first === null) first = last; lastT = now; }
      if (changes > 0 && now - lastT > stableMs) break;
      if (changes === 0 && now - t0 > noChangeMs) break;
      if (now - t0 > maxMs) break; }
    return {first: first && Math.round(first), last: last && Math.round(last), changes, minNB, hash: prev, frames, maxGap: Math.round(maxGap)};
  },
  async pass(i, values, stableMs, noChangeMs, maxMs) { const out = []; for (const v of values) { const r = await this.watch(() => this.set(i, v), stableMs, noChangeMs, maxMs); r.v = v; out.push(r); } return out; },
  async scrub(i, values, intervalMs, stableMs) {
    let [prev] = this.hash(); const t0 = performance.now(); let k = 0, lastSet = t0, done = false; const seq = []; let minNB = 1e9;
    const tick = () => { this.set(i, values[k]); lastSet = performance.now(); k++; if (k < values.length) setTimeout(tick, intervalMs); else done = true; }; tick();
    let lastT = t0;
    while (true) { await this.raf(); const now = performance.now(); const [h, nb] = this.hash(); if (nb < minNB) minNB = nb;
      if (h !== prev) { prev = h; seq.push([Math.round(now - t0), h, nb]); lastT = now; }
      if (done && now - Math.max(lastT, lastSet) > stableMs) break; if (now - t0 > 30000) break; }
    return {setDuration: Math.round(lastSet - t0), nChanges: seq.length, settleAfterLastSet: seq.length ? seq[seq.length - 1][0] - Math.round(lastSet - t0) : null, finalHash: prev, minNB, seq};
  },
  async play(ms) { const b = this.sr().querySelector('button.play-btn'); let [prev] = this.hash(); const t0 = performance.now(); b.click(); const seq = []; let minNB = 1e9;
    while (performance.now() - t0 < ms) { await this.raf(); const [h, nb] = this.hash(); if (nb < minNB) minNB = nb; if (h !== prev) { prev = h; seq.push([Math.round(performance.now() - t0), h, nb]); } }
    b.click(); return {ms, nChanges: seq.length, minNB, seq, label: this.sr().querySelector('.dim-value')?.textContent};
  }
};
