// anybioimage/frontend/viewer/src/entry.js
// Viv backend entry: mount the React shell (layer panel, toolbar, deck.gl
// canvas, T/Z bar). Everything it creates lives in the React tree, so
// unmounting is the whole cleanup; nothing is kept at module level, and
// several viewers on one page do not share state.
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Viewer } from './shell/Viewer.jsx';

function render({ model, el }) {
  const mount = document.createElement('div');
  el.appendChild(mount);
  const root = createRoot(mount);
  root.render(React.createElement(Viewer, { model }));
  return () => {
    root.unmount();
    mount.remove();
  };
}

export default { render };
