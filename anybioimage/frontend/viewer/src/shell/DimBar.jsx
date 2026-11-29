import React, { useEffect, useRef, useState } from 'react';
import { IconPause, IconPlay } from './icons.jsx';
import { setTraits, useModelTrait } from './model.js';

const PLAY_INTERVAL_MS = 200;

function DimSlider({ label, value, count, onChange, children }) {
  return (
    <div className="abi-dim">
      {children}
      <span>{label}</span>
      <input
        type="range"
        className="dim-slider"
        aria-label={`${label} position`}
        min={0}
        max={count - 1}
        step={1}
        value={Math.min(value, count - 1)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="dim-value">{Math.min(value, count - 1) + 1}/{count}</span>
    </div>
  );
}

function Picker({ label, options, value, onChange }) {
  return (
    <label className="abi-pick">
      <span>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    </label>
  );
}

/** T and Z sliders, play, and the scene / well / field selectors. Hidden when there is nothing to pick. */
export function DimBar({ model }) {
  const dimT = useModelTrait(model, 'dim_t') || 1;
  const dimZ = useModelTrait(model, 'dim_z') || 1;
  const t = useModelTrait(model, 'current_t') || 0;
  const z = useModelTrait(model, 'current_z') || 0;
  const scenes = useModelTrait(model, 'scenes') || [];
  const scene = useModelTrait(model, 'current_scene') || '';
  const wells = useModelTrait(model, 'plate_wells') || [];
  const well = useModelTrait(model, 'current_well') || '';
  const fovs = useModelTrait(model, 'plate_fovs') || [];
  const fov = useModelTrait(model, 'current_fov') || '';
  const [playing, setPlaying] = useState(false);

  const live = useRef({ dimT });
  live.current = { dimT };
  useEffect(() => {
    if (!playing) return undefined;
    const timer = setInterval(() => {
      const n = live.current.dimT;
      if (n < 2) return;
      setTraits(model, { current_t: ((model.get('current_t') || 0) + 1) % n });
    }, PLAY_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [playing, model]);
  useEffect(() => { if (dimT < 2) setPlaying(false); }, [dimT]);

  if (dimT < 2 && dimZ < 2 && scenes.length < 2 && wells.length < 1) return null;
  return (
    <div className="abi-dims">
      {wells.length > 0 && (
        <Picker label="Well" options={wells} value={well} onChange={(v) => setTraits(model, { current_well: v })} />
      )}
      {wells.length > 0 && fovs.length > 0 && (
        <Picker label="FOV" options={fovs} value={fov} onChange={(v) => setTraits(model, { current_fov: v })} />
      )}
      {scenes.length > 1 && (
        <Picker label="Scene" options={scenes} value={scene} onChange={(v) => setTraits(model, { current_scene: v })} />
      )}
      {dimT > 1 && (
        <DimSlider label="T" value={t} count={dimT} onChange={(v) => setTraits(model, { current_t: v })}>
          <button
            type="button"
            className="abi-tool play-btn"
            title={playing ? 'Pause' : 'Play through time'}
            aria-label={playing ? 'Pause' : 'Play through time'}
            onClick={() => setPlaying((p) => !p)}
          >{playing ? <IconPause /> : <IconPlay />}</button>
        </DimSlider>
      )}
      {dimZ > 1 && (
        <DimSlider label="Z" value={z} count={dimZ} onChange={(v) => setTraits(model, { current_z: v })} />
      )}
    </div>
  );
}
