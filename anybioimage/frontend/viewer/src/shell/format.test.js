import { describe, it, expect } from 'vitest';
import { formatValue, histogramPath, toDataValue, toFraction } from './format.js';

describe('format', () => {
  it('integers print whole, floats with 3 significant digits', () => {
    expect(formatValue(1234.4, 'uint16')).toBe('1234');
    expect(formatValue(0.123456, 'float32')).toBe('0.123');
    expect(formatValue(1234.5678, 'float32')).toBe('1235');
    expect(formatValue(0, 'float32')).toBe('0');
    expect(formatValue(undefined, 'uint8')).toBe('–');
  });

  it('converts between the 0..1 fraction and data values', () => {
    const ch = { data_min: 100, data_max: 300 };
    expect(toDataValue(ch, 0.5)).toBe(200);
    expect(toFraction(ch, 150)).toBe(0.25);
    expect(toFraction(ch, 1000)).toBe(1);
    expect(toFraction(ch, 0)).toBe(0);
    const small = { data_min: 0, data_max: 0.3 };
    expect(toDataValue(small, 1)).toBeCloseTo(0.3);
    expect(toDataValue({ data_min: 5, data_max: 5 }, 0.5)).toBe(5.5);   // flat channel: span 1
  });

  it('histogramPath is a closed area scaled to the box', () => {
    const d = histogramPath([0, 9, 99, 0], 40, 10);
    expect(d.startsWith('M0,10')).toBe(true);
    expect(d.endsWith('Z')).toBe(true);
    expect(d).toContain('L20,0');                 // the tallest bin (index 2) touches the top
    expect(histogramPath([], 40, 10)).toBe('');
    expect(histogramPath([0, 0], 40, 10)).toBe('');
  });
});
