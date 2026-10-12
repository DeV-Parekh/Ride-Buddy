import { BIKE_CATALOG, bikeGeometryFor } from './bikeCatalog';

describe('bike catalog tyre data (bike lean)', () => {
  it('every bike has plausible stock tyre widths and a lean class', () => {
    for (const b of BIKE_CATALOG) {
      expect(b.tyres.frontMm).toBeGreaterThanOrEqual(60);
      expect(b.tyres.frontMm).toBeLessThanOrEqual(200);
      expect(b.tyres.rearMm).toBeGreaterThanOrEqual(b.tyres.frontMm * 0.9);
      expect(b.tyres.rearMm).toBeLessThanOrEqual(240);
      expect(['SCOOTER', 'COMMUTER', 'STREET', 'RETRO', 'CRUISER', 'ADV']).toContain(b.leanClass);
    }
  });

  it('maps a catalog id to engine geometry and an unknown bike to null', () => {
    expect(bikeGeometryFor('hero-hf-deluxe')).toEqual({ tyreFrontWidthMm: 69.8, tyreRearWidthMm: 69.8, leanClass: 'COMMUTER' });
    expect(bikeGeometryFor(null)).toBeNull();
    expect(bikeGeometryFor('not-a-bike')).toBeNull();
  });
});
