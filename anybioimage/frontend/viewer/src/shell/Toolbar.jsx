import React from 'react';
import { IconFit, IconPan, IconPoint, IconPolygon, IconRect, IconSelect, IconTrash } from './icons.jsx';

const DRAW_TOOLS = [
  ['select', 'Select (V)', IconSelect],
  ['draw', 'Rectangle (R)', IconRect],
  ['polygon', 'Polygon (G)', IconPolygon],
  ['point', 'Point (O)', IconPoint],
];

function Tool({ on, title, onClick, danger, disabled, children }) {
  return (
    <button
      type="button"
      className={`abi-tool${on ? ' abi-on' : ''}${danger ? ' abi-danger' : ''}`}
      title={title}
      aria-label={title}
      aria-pressed={on === undefined ? undefined : Boolean(on)}
      disabled={disabled}
      onClick={onClick}
    >{children}</button>
  );
}

/** Pan and fit always; drawing tools only while the shapes layer is active. */
export function Toolbar({ tool, shapesActive, hasSelection, onTool, onFit, onDelete, children }) {
  return (
    <div className="abi-bar" role="toolbar" aria-label="Tools">
      <Tool on={tool === 'pan'} title="Pan (P)" onClick={() => onTool('pan')}><IconPan /></Tool>
      <Tool title="Fit image to view" onClick={onFit}><IconFit /></Tool>
      {shapesActive && (
        <>
          <span className="abi-sep" />
          {DRAW_TOOLS.map(([mode, title, Icon]) => (
            <Tool key={mode} on={tool === mode} title={title} onClick={() => onTool(mode)}><Icon /></Tool>
          ))}
          <span className="abi-sep" />
          <Tool title="Delete selected shape (Delete)" danger disabled={!hasSelection} onClick={onDelete}>
            <IconTrash />
          </Tool>
        </>
      )}
      <span className="abi-grow" />
      {children}
    </div>
  );
}
