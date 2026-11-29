import { describe, it, expect, vi } from 'vitest';
import { buildImageLayerProps } from './buildImageLayer.js';

vi.mock('@hms-dbmi/viv', () => ({
  AdditiveColormapExtension: class AdditiveColormapExtension {
    constructor() { this.name = 'AdditiveColormapExtension'; }
  },
  MAX_CHANNELS: 6,
}));

describe('buildImageLayerProps', () => {
  const sources = [{ shape: [1, 3, 1, 2048, 2048], labels: ['t','c','z','y','x'] }];
  const channels = [
    { index: 0, visible: true, color_kind: 'solid', color: '#ff0000',
      data_min: 0, data_max: 65535, min: 0.1, max: 0.9 },
    { index: 1, visible: false, color_kind: 'solid', color: '#00ff00',
      data_min: 0, data_max: 65535, min: 0, max: 1 },
    { index: 2, visible: true, color_kind: 'lut', lut: 'viridis',
      data_min: 0, data_max: 65535, min: 0, max: 1 },
  ];

  it('maps visible channels to selections/colors/contrastLimits', () => {
    const props = buildImageLayerProps({
      sources, channels, currentT: 2, currentZ: 0, displayMode: 'composite',
    });
    expect(props.selections).toEqual([
      { t: 2, c: 0, z: 0 },
      { t: 2, c: 2, z: 0 },
    ]);
    expect(props.contrastLimits[0]).toEqual([6553.5, 58981.5]);
    expect(props.channelsVisible).toEqual([true, true]);
  });

  it('keeps the same selections array when only contrast or colour changes', () => {
    const sources = [{ labels: ['t', 'c', 'z', 'y', 'x'] }];
    const chans = [{ index: 0, visible: true, color: '#ff0000', min: 0, max: 1 },
      { index: 1, visible: true, color: '#00ff00', min: 0, max: 1 }];
    const a = buildImageLayerProps({ sources, channels: chans, currentT: 2, currentZ: 1 });
    const b = buildImageLayerProps({
      sources, channels: [{ ...chans[0], max: 0.5, color: '#0000ff' }, chans[1]], currentT: 2, currentZ: 1,
    });
    expect(b.selections).toBe(a.selections);
    expect(b.contrastLimits).not.toEqual(a.contrastLimits);
    const c = buildImageLayerProps({ sources, channels: chans, currentT: 3, currentZ: 1 });
    expect(c.selections).not.toBe(a.selections);
    const d = buildImageLayerProps({
      sources, channels: [{ ...chans[0], visible: false }, chans[1]], currentT: 3, currentZ: 1,
    });
    expect(d.selections).toEqual([{ c: 1, t: 3, z: 1 }]);
    const other = buildImageLayerProps({
      sources: [{ labels: ['t', 'c', 'z', 'y', 'x'] }], channels: chans, currentT: 3, currentZ: 1,
    });
    expect(other.selections).not.toBe(c.selections);
  });

  it('maps a float channel with a range under 1 to its real limits', () => {
    const props = buildImageLayerProps({
      sources: [{ labels: ['t', 'c', 'z', 'y', 'x'] }],
      channels: [{ index: 0, visible: true, color: '#ffffff', data_min: 0, data_max: 0.3, min: 0, max: 1 }],
      currentT: 0, currentZ: 0,
    });
    expect(props.contrastLimits[0][0]).toBeCloseTo(0);
    expect(props.contrastLimits[0][1]).toBeCloseTo(0.3);
  });

  it('single mode keeps only the active channel', () => {
    const props = buildImageLayerProps({
      sources, channels, currentT: 0, currentZ: 0, displayMode: 'single', activeChannel: 2,
    });
    expect(props.selections).toEqual([{ t: 0, c: 2, z: 0 }]);
  });

  it('clamps visible channels to Viv\'s MAX_CHANNELS (6)', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({
      index: i, visible: true, color_kind: 'solid', color: '#ffffff',
      data_min: 0, data_max: 255, min: 0, max: 1,
    }));
    const props = buildImageLayerProps({
      sources, channels: many, currentT: 0, currentZ: 0, displayMode: 'composite',
    });
    expect(props.selections.length).toBe(6);
  });

  it('uses AdditiveColormapExtension when a visible channel has LUT mode', () => {
    const ch = [{ index: 0, visible: true, color_kind: 'lut', lut: 'magma',
                  data_min: 0, data_max: 255, min: 0, max: 1 }];
    const props = buildImageLayerProps({
      sources, channels: ch, currentT: 0, currentZ: 0, displayMode: 'composite',
    });
    expect(props.colormap).toBe('magma');
    expect(props.extensions).toBeTruthy();
    expect(props.extensions.length).toBe(1);
  });

  it('omits extensions/colormap keys entirely when only solid-colour channels', () => {
    const solidChannels = [
      { index: 0, visible: true, color_kind: 'solid', color: '#ff0000',
        data_min: 0, data_max: 255, min: 0, max: 1 },
    ];
    const props = buildImageLayerProps({
      sources, channels: solidChannels, currentT: 0, currentZ: 0, displayMode: 'composite',
    });
    // Passing extensions: undefined would clobber Viv's default — verify absence.
    expect('extensions' in props).toBe(false);
    expect('colormap' in props).toBe(false);
  });

  it('omits t from selections when source has no t axis (e.g. remote OME-Zarr with axes=[c,z,y,x])', () => {
    // IDR zarr 6001240 has axes ['c','z','y','x'] — no time dimension.
    // Passing { t: ... } to such a source throws "Invalid indexer key: t".
    const zarrSources = [{ shape: [2, 236, 275, 271], labels: ['c', 'z', 'y', 'x'] }];
    const props = buildImageLayerProps({
      sources: zarrSources,
      channels: [
        { index: 0, visible: true, color_kind: 'solid', color: '#0000ff',
          data_min: 0, data_max: 65535, min: 0, max: 1 },
        { index: 1, visible: true, color_kind: 'solid', color: '#ffff00',
          data_min: 0, data_max: 65535, min: 0, max: 1 },
      ],
      currentT: 0, currentZ: 3, displayMode: 'composite',
    });
    // selections must NOT include 't' key — source has no t axis
    expect(props.selections).toEqual([
      { c: 0, z: 3 },
      { c: 1, z: 3 },
    ]);
    expect(props.selections[0]).not.toHaveProperty('t');
  });

  it('omits z from selections when source has no z axis', () => {
    const flatSources = [{ shape: [1, 3, 512, 512], labels: ['t', 'c', 'y', 'x'] }];
    const props = buildImageLayerProps({
      sources: flatSources,
      channels: [
        { index: 0, visible: true, color_kind: 'solid', color: '#ff0000',
          data_min: 0, data_max: 255, min: 0, max: 1 },
      ],
      currentT: 2, currentZ: 0, displayMode: 'composite',
    });
    expect(props.selections).toEqual([{ t: 2, c: 0 }]);
    expect(props.selections[0]).not.toHaveProperty('z');
  });
});
