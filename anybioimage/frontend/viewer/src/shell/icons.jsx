// Inline icons: 16 px, stroke follows the text colour.
import React from 'react';

const Svg = ({ children, fill = 'none' }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill={fill} stroke="currentColor"
    strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

export const IconPan = () => (
  <Svg><path d="M5.5 8V3.5a1 1 0 0 1 2 0V7m0-3.5V2.8a1 1 0 0 1 2 0V7m0-3.2a1 1 0 0 1 2 0V8m0-2.4a1 1 0 0 1 2 0v4.2c0 2.4-1.7 4-4.2 4-1.8 0-2.9-.8-3.8-2.2L3 8.8a1 1 0 0 1 1.7-1L5.5 9" /></Svg>
);
export const IconSelect = () => (<Svg><path d="M3 2.5l3.6 10 1.7-4 4-1.7z" /></Svg>);
export const IconRect = () => (<Svg><rect x="2.5" y="3.5" width="11" height="9" rx="1" /></Svg>);
export const IconPolygon = () => (<Svg><path d="M8 2.2l5.5 4-2.1 6.6H4.6L2.5 6.2z" /></Svg>);
export const IconPoint = () => (<Svg><circle cx="8" cy="8" r="2.4" fill="currentColor" /><circle cx="8" cy="8" r="5.5" /></Svg>);
export const IconFit = () => (<Svg><path d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" /></Svg>);
export const IconTrash = () => (<Svg><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M6.8 7v4M9.2 7v4" /></Svg>);
export const IconEye = () => (<Svg><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" /><circle cx="8" cy="8" r="1.9" /></Svg>);
export const IconEyeOff = () => (<Svg><path d="M2.5 2.5l11 11M6.4 4A6.6 6.6 0 0 1 8 3.5c4 0 6.5 4.5 6.5 4.5a11 11 0 0 1-2 2.5M9.6 12.2A6 6 0 0 1 8 12.5C4 12.5 1.5 8 1.5 8a11 11 0 0 1 2.3-2.7" /></Svg>);
export const IconPlay = () => (<Svg fill="currentColor"><path d="M4.5 3l8 5-8 5z" /></Svg>);
export const IconPause = () => (<Svg fill="currentColor"><path d="M4 3h3v10H4zM9 3h3v10H9z" /></Svg>);
export const IconChevronLeft = () => (<Svg><path d="M9.5 3.5L5 8l4.5 4.5" /></Svg>);
export const IconChevronRight = () => (<Svg><path d="M6.5 3.5L11 8l-4.5 4.5" /></Svg>);
export const IconDownload = () => (<Svg><path d="M8 2.5v8M4.8 7.5L8 10.7l3.2-3.2M3 13.5h10" /></Svg>);
export const IconShapes = () => (<Svg><rect x="2" y="2.5" width="7" height="7" rx="1" /><circle cx="11" cy="11" r="3" /></Svg>);
