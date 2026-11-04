import type { BikeGeometry, LeanClass } from '@/engine/types';

/**
 * Seed list of popular bikes in India for the bike picker (research §7.1). UI-only: the rider can always type any
 * make/model. `id` is stable and stored as `bikes.catalog_id`.
 */
export interface CatalogBike {
  id: string;
  make: string;
  model: string;
  /** Engine displacement in cc, for display only. */
  cc?: number;
  /** Bike class for the bike-lean CoM height (CONTRACTS §3.3 v1.8). */
  leanClass: LeanClass;
  /**
   * Stock India-spec tyre sizes and section widths in mm (inch sizes converted), from docs/research/bike-lean.md §3.
   * `verified` is false where only one source was found or sources conflicted.
   */
  tyres: { front: string; rear: string; frontMm: number; rearMm: number; verified: boolean };
}

const RE = 'Royal Enfield';

export const BIKE_CATALOG: readonly CatalogBike[] = [
  { id: 're-guerrilla-450', make: RE, model: 'Guerrilla 450', cc: 452, leanClass: 'STREET', tyres: { front: '120/70-17', rear: '160/60-17', frontMm: 120, rearMm: 160, verified: true } },
  { id: 're-himalayan-450', make: RE, model: 'Himalayan 450', cc: 452, leanClass: 'ADV', tyres: { front: '90/90-21', rear: '140/80-17', frontMm: 90, rearMm: 140, verified: true } },
  { id: 're-scram-440', make: RE, model: 'Scram 440', cc: 443, leanClass: 'ADV', tyres: { front: '100/90-19', rear: '120/90-17', frontMm: 100, rearMm: 120, verified: false } },
  { id: 're-hunter-350', make: RE, model: 'Hunter 350', cc: 349, leanClass: 'RETRO', tyres: { front: '110/70-17', rear: '140/70-17', frontMm: 110, rearMm: 140, verified: true } },
  { id: 're-classic-350', make: RE, model: 'Classic 350', cc: 349, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '120/80-18', frontMm: 100, rearMm: 120, verified: true } },
  { id: 're-bullet-350', make: RE, model: 'Bullet 350', cc: 349, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '120/80-18', frontMm: 100, rearMm: 120, verified: true } },
  { id: 're-meteor-350', make: RE, model: 'Meteor 350', cc: 349, leanClass: 'CRUISER', tyres: { front: '100/90-19', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: true } },
  { id: 're-goan-classic-350', make: RE, model: 'Goan Classic 350', cc: 349, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '130/90-16', frontMm: 100, rearMm: 130, verified: false } },
  { id: 're-interceptor-650', make: RE, model: 'Interceptor 650', cc: 648, leanClass: 'RETRO', tyres: { front: '100/90-18', rear: '130/70-18', frontMm: 100, rearMm: 130, verified: true } },
  { id: 're-continental-gt-650', make: RE, model: 'Continental GT 650', cc: 648, leanClass: 'RETRO', tyres: { front: '100/90-18', rear: '130/70-18', frontMm: 100, rearMm: 130, verified: true } },
  { id: 're-super-meteor-650', make: RE, model: 'Super Meteor 650', cc: 648, leanClass: 'CRUISER', tyres: { front: '100/90-19', rear: '150/80-16', frontMm: 100, rearMm: 150, verified: true } },
  { id: 're-shotgun-650', make: RE, model: 'Shotgun 650', cc: 648, leanClass: 'CRUISER', tyres: { front: '100/90-18', rear: '150/70-17', frontMm: 100, rearMm: 150, verified: true } },
  { id: 're-bear-650', make: RE, model: 'Bear 650', cc: 648, leanClass: 'ADV', tyres: { front: '100/90-19', rear: '140/80-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 're-classic-650', make: RE, model: 'Classic 650', cc: 648, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '140/70-18', frontMm: 100, rearMm: 140, verified: true } },
  { id: 'hero-splendor-plus', make: 'Hero', model: 'Splendor+', cc: 97, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '80/100-18', frontMm: 80, rearMm: 80, verified: true } },
  { id: 'hero-passion-pro', make: 'Hero', model: 'Passion Pro', cc: 113, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '80/100-18', frontMm: 80, rearMm: 80, verified: false } },
  { id: 'hero-super-splendor', make: 'Hero', model: 'Super Splendor', cc: 124, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '90/90-18', frontMm: 80, rearMm: 90, verified: false } },
  { id: 'hero-hf-deluxe', make: 'Hero', model: 'HF Deluxe', cc: 97, leanClass: 'COMMUTER', tyres: { front: '2.75-18', rear: '2.75-18', frontMm: 69.8, rearMm: 69.8, verified: true } },
  { id: 'hero-glamour', make: 'Hero', model: 'Glamour', cc: 125, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '100/80-18', frontMm: 80, rearMm: 100, verified: false } },
  { id: 'hero-xtreme-125r', make: 'Hero', model: 'Xtreme 125R', cc: 125, leanClass: 'COMMUTER', tyres: { front: '90/90-17', rear: '120/80-17', frontMm: 90, rearMm: 120, verified: true } },
  { id: 'hero-xtreme-160r-4v', make: 'Hero', model: 'Xtreme 160R 4V', cc: 163, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '130/70-17', frontMm: 100, rearMm: 130, verified: true } },
  { id: 'hero-xpulse-200-4v', make: 'Hero', model: 'Xpulse 200 4V', cc: 200, leanClass: 'ADV', tyres: { front: '90/90-21', rear: '120/80-18', frontMm: 90, rearMm: 120, verified: true } },
  { id: 'hero-mavrick-440', make: 'Hero', model: 'Mavrick 440', cc: 440, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: true } },
  { id: 'hero-karizma-xmr', make: 'Hero', model: 'Karizma XMR', cc: 210, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'honda-shine-100', make: 'Honda', model: 'Shine 100', cc: 99, leanClass: 'COMMUTER', tyres: { front: '2.75-17', rear: '3.00-17', frontMm: 69.8, rearMm: 76.2, verified: true } },
  { id: 'honda-livo', make: 'Honda', model: 'Livo', cc: 110, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '80/100-18', frontMm: 80, rearMm: 80, verified: false } },
  { id: 'honda-shine-125', make: 'Honda', model: 'Shine 125', cc: 124, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '80/100-18', frontMm: 80, rearMm: 80, verified: true } },
  { id: 'honda-sp-125', make: 'Honda', model: 'SP 125', cc: 124, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '100/80-18', frontMm: 80, rearMm: 100, verified: true } },
  { id: 'honda-unicorn', make: 'Honda', model: 'Unicorn', cc: 163, leanClass: 'COMMUTER', tyres: { front: '80/100-18', rear: '100/90-18', frontMm: 80, rearMm: 100, verified: true } },
  { id: 'honda-hornet-2', make: 'Honda', model: 'Hornet 2.0', cc: 184, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '140/70-17', frontMm: 110, rearMm: 140, verified: true } },
  { id: 'honda-cb350-hness', make: 'Honda', model: "CB350 H'ness", cc: 348, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '130/70-18', frontMm: 100, rearMm: 130, verified: true } },
  { id: 'honda-cb350rs', make: 'Honda', model: 'CB350RS', cc: 348, leanClass: 'RETRO', tyres: { front: '100/90-19', rear: '150/70-17', frontMm: 100, rearMm: 150, verified: false } },
  { id: 'honda-activa', make: 'Honda', model: 'Activa', cc: 110, leanClass: 'SCOOTER', tyres: { front: '90/90-12', rear: '90/100-10', frontMm: 90, rearMm: 90, verified: true } },
  { id: 'bajaj-platina', make: 'Bajaj', model: 'Platina', cc: 102, leanClass: 'COMMUTER', tyres: { front: '2.75-17', rear: '3.00-17', frontMm: 69.8, rearMm: 76.2, verified: true } },
  { id: 'bajaj-pulsar-150', make: 'Bajaj', model: 'Pulsar 150', cc: 149, leanClass: 'STREET', tyres: { front: '80/100-17', rear: '100/90-17', frontMm: 80, rearMm: 100, verified: false } },
  { id: 'bajaj-pulsar-220f', make: 'Bajaj', model: 'Pulsar 220F', cc: 220, leanClass: 'STREET', tyres: { front: '90/90-17', rear: '120/80-17', frontMm: 90, rearMm: 120, verified: false } },
  { id: 'bajaj-pulsar-125', make: 'Bajaj', model: 'Pulsar 125', cc: 125, leanClass: 'COMMUTER', tyres: { front: '80/100-17', rear: '100/90-17', frontMm: 80, rearMm: 100, verified: false } },
  { id: 'bajaj-pulsar-n160', make: 'Bajaj', model: 'Pulsar N160', cc: 165, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '130/70-17', frontMm: 100, rearMm: 130, verified: true } },
  { id: 'bajaj-pulsar-ns200', make: 'Bajaj', model: 'Pulsar NS200', cc: 199, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '130/70-17', frontMm: 100, rearMm: 130, verified: false } },
  { id: 'bajaj-pulsar-n250', make: 'Bajaj', model: 'Pulsar N250', cc: 249, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '140/70-17', frontMm: 110, rearMm: 140, verified: false } },
  { id: 'bajaj-pulsar-rs200', make: 'Bajaj', model: 'Pulsar RS200', cc: 199, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '130/70-17', frontMm: 100, rearMm: 130, verified: true } },
  { id: 'bajaj-dominar-400', make: 'Bajaj', model: 'Dominar 400', cc: 373, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: true } },
  { id: 'bajaj-avenger', make: 'Bajaj', model: 'Avenger', cc: 160, leanClass: 'CRUISER', tyres: { front: '90/90-17', rear: '130/90-15', frontMm: 90, rearMm: 130, verified: true } },
  { id: 'tvs-raider-125', make: 'TVS', model: 'Raider 125', cc: 124, leanClass: 'COMMUTER', tyres: { front: '80/100-17', rear: '100/90-17', frontMm: 80, rearMm: 100, verified: false } },
  { id: 'tvs-radeon', make: 'TVS', model: 'Radeon', cc: 110, leanClass: 'COMMUTER', tyres: { front: '2.75-18', rear: '3.00-18', frontMm: 69.8, rearMm: 76.2, verified: false } },
  { id: 'tvs-star-city-plus', make: 'TVS', model: 'Star City+', cc: 110, leanClass: 'COMMUTER', tyres: { front: '2.75-17', rear: '3.00-17', frontMm: 69.8, rearMm: 76.2, verified: false } },
  { id: 'tvs-apache-rtr-160-2v', make: 'TVS', model: 'Apache RTR 160 2V', cc: 160, leanClass: 'STREET', tyres: { front: '90/90-17', rear: '110/80-17', frontMm: 90, rearMm: 110, verified: false } },
  { id: 'tvs-apache-rtr-160-4v', make: 'TVS', model: 'Apache RTR 160 4V', cc: 160, leanClass: 'STREET', tyres: { front: '90/90-17', rear: '130/70-17', frontMm: 90, rearMm: 130, verified: false } },
  { id: 'tvs-apache-rtr-200-4v', make: 'TVS', model: 'Apache RTR 200 4V', cc: 198, leanClass: 'STREET', tyres: { front: '90/90-17', rear: '130/70-17', frontMm: 90, rearMm: 130, verified: true } },
  { id: 'tvs-apache-rtr-310', make: 'TVS', model: 'Apache RTR 310', cc: 312, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: false } },
  { id: 'tvs-apache-rr-310', make: 'TVS', model: 'Apache RR 310', cc: 312, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: true } },
  { id: 'tvs-ronin', make: 'TVS', model: 'Ronin', cc: 225, leanClass: 'RETRO', tyres: { front: '110/70-17', rear: '130/70-17', frontMm: 110, rearMm: 130, verified: true } },
  { id: 'tvs-jupiter', make: 'TVS', model: 'Jupiter', cc: 113, leanClass: 'SCOOTER', tyres: { front: '90/90-12', rear: '90/90-12', frontMm: 90, rearMm: 90, verified: false } },
  { id: 'tvs-ntorq-125', make: 'TVS', model: 'Ntorq 125', cc: 124, leanClass: 'SCOOTER', tyres: { front: '100/80-12', rear: '110/80-12', frontMm: 100, rearMm: 110, verified: true } },
  { id: 'yamaha-fz-s', make: 'Yamaha', model: 'FZ-S', cc: 149, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/60-17', frontMm: 100, rearMm: 140, verified: true } },
  { id: 'yamaha-fz-x', make: 'Yamaha', model: 'FZ-X', cc: 149, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/60-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'yamaha-mt-15', make: 'Yamaha', model: 'MT-15', cc: 155, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'yamaha-r15', make: 'Yamaha', model: 'R15', cc: 155, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'suzuki-gixxer', make: 'Suzuki', model: 'Gixxer', cc: 155, leanClass: 'STREET', tyres: { front: '100/80-17', rear: '140/60-17', frontMm: 100, rearMm: 140, verified: true } },
  { id: 'suzuki-v-strom-sx', make: 'Suzuki', model: 'V-Strom SX', cc: 249, leanClass: 'ADV', tyres: { front: '100/90-19', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'suzuki-access-125', make: 'Suzuki', model: 'Access 125', cc: 124, leanClass: 'SCOOTER', tyres: { front: '90/90-12', rear: '90/100-10', frontMm: 90, rearMm: 90, verified: true } },
  { id: 'ktm-200-duke', make: 'KTM', model: '200 Duke', cc: 199, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: false } },
  { id: 'ktm-250-duke', make: 'KTM', model: '250 Duke', cc: 249, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: false } },
  { id: 'ktm-390-duke', make: 'KTM', model: '390 Duke', cc: 399, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: true } },
  { id: 'ktm-rc-390', make: 'KTM', model: 'RC 390', cc: 373, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: true } },
  { id: 'ktm-390-adventure', make: 'KTM', model: '390 Adventure', cc: 399, leanClass: 'ADV', tyres: { front: '90/90-21', rear: '140/80-17', frontMm: 90, rearMm: 140, verified: false } },
  { id: 'triumph-speed-400', make: 'Triumph', model: 'Speed 400', cc: 398, leanClass: 'STREET', tyres: { front: '110/70-17', rear: '150/60-17', frontMm: 110, rearMm: 150, verified: false } },
  { id: 'triumph-scrambler-400-x', make: 'Triumph', model: 'Scrambler 400 X', cc: 398, leanClass: 'ADV', tyres: { front: '100/90-19', rear: '140/80-17', frontMm: 100, rearMm: 140, verified: false } },
  { id: 'hd-x440', make: 'Harley-Davidson', model: 'X440', cc: 440, leanClass: 'RETRO', tyres: { front: '100/90-18', rear: '140/70-17', frontMm: 100, rearMm: 140, verified: true } },
  { id: 'jawa-42', make: 'Jawa', model: '42', cc: 294, leanClass: 'RETRO', tyres: { front: '90/90-18', rear: '120/80-17', frontMm: 90, rearMm: 120, verified: true } },
  { id: 'yezdi-adventure', make: 'Yezdi', model: 'Adventure', cc: 334, leanClass: 'ADV', tyres: { front: '90/90-21', rear: '130/80-17', frontMm: 90, rearMm: 130, verified: false } },
];

export function catalogBike(id: string | null | undefined): CatalogBike | undefined {
  return id ? BIKE_CATALOG.find((b) => b.id === id) : undefined;
}

/** Bike-lean geometry for the engine (CONTRACTS §2 v1.8); null for a bike not in the catalog (core then uses its default). */
export function bikeGeometryFor(catalogId: string | null | undefined): BikeGeometry | null {
  const b = catalogBike(catalogId);
  return b ? { tyreFrontWidthMm: b.tyres.frontMm, tyreRearWidthMm: b.tyres.rearMm, leanClass: b.leanClass } : null;
}

/** Case- and punctuation-insensitive search over make + model ("guerilla" still finds "Guerrilla"). */
export function searchCatalog(query: string): CatalogBike[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const q = norm(query);
  if (q === '') return [...BIKE_CATALOG];
  const loose = (s: string) => norm(s).replace(/(.)\1+/g, '$1');
  const lq = loose(query);
  return BIKE_CATALOG.filter((b) => {
    const full = `${b.make} ${b.model}`;
    return norm(full).includes(q) || norm(b.model).includes(q) || loose(full).includes(lq);
  });
}

export function groupByMake(list: readonly CatalogBike[]): { make: string; bikes: CatalogBike[] }[] {
  const groups = new Map<string, CatalogBike[]>();
  for (const b of list) {
    const g = groups.get(b.make) ?? [];
    g.push(b);
    groups.set(b.make, g);
  }
  return [...groups.entries()].map(([make, bikes]) => ({ make, bikes }));
}
