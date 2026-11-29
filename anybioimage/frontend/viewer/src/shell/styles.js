// All shell CSS. Injected by the shell itself because marimo renders the
// widget in a shadow root, where page stylesheets do not reach.
export const CSS = `
.abi-root {
  --abi-bg: #17191d; --abi-panel: #212429; --abi-raise: #2c3038; --abi-line: #343943;
  --abi-text: #dfe2e8; --abi-dim: #8d94a1; --abi-accent: #4c9ffe; --abi-danger: #ef6a6a;
  display: flex; width: 100%; box-sizing: border-box; overflow: hidden;
  background: var(--abi-bg); color: var(--abi-text);
  border: 1px solid var(--abi-line); border-radius: 8px;
  font: 12px/1.35 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
  outline: none; text-align: left;
}
.abi-root *, .abi-root *::before, .abi-root *::after { box-sizing: border-box; }
.abi-root:focus-visible { border-color: var(--abi-accent); }
.abi-root button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; }
.abi-root input, .abi-root select { font: inherit; color: inherit; margin: 0; }

.abi-side { width: 210px; flex: none; display: flex; flex-direction: column; min-height: 0;
  background: var(--abi-panel); border-right: 1px solid var(--abi-line); }
.abi-side.abi-collapsed { width: 38px; align-items: center; }
.abi-side-head { display: flex; align-items: center; height: 36px; padding: 0 6px 0 10px; flex: none;
  border-bottom: 1px solid var(--abi-line); }
.abi-collapsed .abi-side-head { padding: 0; justify-content: center; width: 100%; }
.abi-caps { font-size: 10px; letter-spacing: .07em; text-transform: uppercase; color: var(--abi-dim); }
.abi-grow { flex: 1; min-width: 0; }
.abi-scroll { overflow-y: auto; min-height: 0; padding: 6px; scrollbar-width: thin; }
.abi-list { flex: 0 1 auto; max-height: 45%; }
.abi-controls { flex: 1 1 0; border-top: 1px solid var(--abi-line); padding: 8px 10px; }
.abi-status { flex: none; padding: 6px 10px; border-top: 1px solid var(--abi-line); color: var(--abi-dim);
  font-variant-numeric: tabular-nums; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.abi-status span + span::before { content: '·'; margin: 0 6px; }

.abi-row { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 6px; border-radius: 5px;
  cursor: pointer; border: 1px solid transparent; }
.abi-row:hover { background: var(--abi-raise); }
.abi-row.abi-active { background: var(--abi-raise); border-color: var(--abi-accent); }
.abi-row-name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.abi-kind { color: var(--abi-dim); font-size: 10px; }
.abi-eye { display: grid; place-items: center; width: 20px; height: 20px; border-radius: 4px; color: var(--abi-accent); flex: none; }
.abi-eye.abi-off { color: var(--abi-dim); }
.abi-eye:hover { background: var(--abi-line); }
.abi-swatch { width: 12px; height: 12px; border-radius: 3px; flex: none; border: 1px solid rgba(255,255,255,.25); }
.abi-root input[type=color].abi-swatch { padding: 0; background: none; cursor: pointer; appearance: none; -webkit-appearance: none; }
.abi-root input[type=color].abi-swatch::-webkit-color-swatch-wrapper { padding: 0; }
.abi-root input[type=color].abi-swatch::-webkit-color-swatch { border: 0; border-radius: 2px; }
.abi-root input[type=color].abi-swatch::-moz-color-swatch { border: 0; border-radius: 2px; }
.abi-dot { width: 14px; height: 14px; border-radius: 4px; margin: 5px 0; border: 1px solid rgba(255,255,255,.25); }
.abi-dot.abi-active { outline: 2px solid var(--abi-accent); outline-offset: 2px; }

.abi-ctl-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.abi-ctl-title { font-weight: 600; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.abi-field { display: grid; grid-template-columns: 34px 1fr auto; align-items: center; gap: 8px; height: 24px; color: var(--abi-dim); }
.abi-field output { color: var(--abi-text); font-variant-numeric: tabular-nums; min-width: 34px; text-align: right; }
.abi-check { display: flex; align-items: center; gap: 8px; height: 24px; color: var(--abi-text); cursor: pointer; }
.abi-hist { display: block; width: 100%; height: 44px; margin-bottom: 4px; background: var(--abi-bg); border-radius: 4px; }
.abi-note { color: var(--abi-dim); margin: 6px 0 0; }
.abi-btn { height: 22px; padding: 0 8px !important; border-radius: 4px; border: 1px solid var(--abi-line) !important; color: var(--abi-text); }
.abi-btn:hover { background: var(--abi-raise); }
.abi-btn.abi-danger:hover { border-color: var(--abi-danger) !important; color: var(--abi-danger); }

.abi-root input[type=range] { appearance: none; -webkit-appearance: none; width: 100%; height: 16px; background: none; cursor: pointer; padding: 0; }
.abi-root input[type=range]::-webkit-slider-runnable-track { height: 4px; border-radius: 2px; background: var(--abi-line); }
.abi-root input[type=range]::-moz-range-track { height: 4px; border-radius: 2px; background: var(--abi-line); }
.abi-root input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 12px; height: 12px; margin-top: -4px; border-radius: 50%; background: var(--abi-accent); border: 0; }
.abi-root input[type=range]::-moz-range-thumb { width: 12px; height: 12px; border-radius: 50%; background: var(--abi-accent); border: 0; }
.abi-root input[type=checkbox] { accent-color: var(--abi-accent); width: 14px; height: 14px; }
.abi-root select { height: 22px; background: var(--abi-raise); border: 1px solid var(--abi-line); border-radius: 4px; padding: 0 4px; max-width: 150px; }

.abi-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.abi-bar { display: flex; align-items: center; gap: 2px; height: 36px; padding: 0 8px; flex: none; overflow: hidden;
  background: var(--abi-panel); border-bottom: 1px solid var(--abi-line); }
.abi-tool { display: grid; place-items: center; width: 26px; height: 26px; border-radius: 5px; color: var(--abi-dim); }
.abi-tool:hover { background: var(--abi-raise); color: var(--abi-text); }
.abi-tool.abi-on { background: var(--abi-accent); color: #fff; }
.abi-tool.abi-danger:hover { color: var(--abi-danger); }
.abi-tool:disabled { opacity: .35; cursor: default; }
.abi-sep { width: 1px; height: 16px; background: var(--abi-line); margin: 0 6px; }
.abi-bar .abi-tool { flex: none; }
.abi-bar .abi-status { border: 0; padding: 0 2px; flex: 0 1 auto; min-width: 0; }

.abi-stage { position: relative; flex: 1; min-height: 0; background: #050607; overflow: hidden; touch-action: none; }
.abi-fill { position: absolute; inset: 0; }
.abi-message { position: absolute; inset: 0; display: grid; place-items: center; color: var(--abi-dim); padding: 16px; text-align: center; }
.abi-error { color: var(--abi-danger); white-space: pre-wrap; }
.abi-badge { position: absolute; left: 8px; top: 8px; padding: 3px 8px; border-radius: 4px; pointer-events: none;
  background: rgba(23,25,29,.85); border: 1px solid var(--abi-line); color: var(--abi-text); }

.abi-dims { display: flex; align-items: center; gap: 10px; min-height: 34px; padding: 4px 10px; flex: none; flex-wrap: wrap;
  background: var(--abi-panel); border-top: 1px solid var(--abi-line); color: var(--abi-dim); }
.abi-dim { display: flex; align-items: center; gap: 6px; flex: 1 1 160px; min-width: 120px; }
.abi-dim input[type=range] { flex: 1; min-width: 0; }
.abi-dim .dim-value { color: var(--abi-text); font-variant-numeric: tabular-nums; min-width: 40px; text-align: right; }
.abi-pick { display: flex; align-items: center; gap: 6px; }
@media (prefers-reduced-motion: no-preference) { .abi-tool, .abi-row, .abi-eye { transition: background .12s, color .12s; } }
`;
