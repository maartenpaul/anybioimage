// Orthographic view math for the shell. The view state is deck.gl's
// OrthographicView state: `target` is the image point at the centre of the
// canvas, `zoom` is log2 of screen pixels per image pixel. Image y grows
// downward, like the screen. Plain functions, so tools can be tested
// without a canvas.

export function scaleOf(viewState) {
  return 2 ** (viewState?.zoom ?? 0);
}

export function screenToImage(viewState, { width, height }, [sx, sy]) {
  const s = scaleOf(viewState);
  const [tx, ty] = viewState.target;
  return [tx + (sx - width / 2) / s, ty + (sy - height / 2) / s];
}

export function imageToScreen(viewState, { width, height }, [x, y]) {
  const s = scaleOf(viewState);
  const [tx, ty] = viewState.target;
  return [(x - tx) * s + width / 2, (y - ty) * s + height / 2];
}

/** View state that shows the whole image, centred, with a small margin. */
export function fitView({ width, height }, imageW, imageH, margin = 0.98) {
  const w = Math.max(imageW || 0, 1);
  const h = Math.max(imageH || 0, 1);
  const fit = Math.min(Math.max(width, 1) / w, Math.max(height, 1) / h) * margin;
  return { target: [w / 2, h / 2, 0], zoom: Math.log2(fit) };
}
