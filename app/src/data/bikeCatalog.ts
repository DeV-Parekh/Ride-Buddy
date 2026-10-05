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
}

const RE = 'Royal Enfield';

export const BIKE_CATALOG: readonly CatalogBike[] = [
  { id: 're-guerrilla-450', make: RE, model: 'Guerrilla 450', cc: 452 },
  { id: 're-himalayan-450', make: RE, model: 'Himalayan 450', cc: 452 },
  { id: 're-scram-440', make: RE, model: 'Scram 440', cc: 443 },
  { id: 're-hunter-350', make: RE, model: 'Hunter 350', cc: 349 },
  { id: 're-classic-350', make: RE, model: 'Classic 350', cc: 349 },
  { id: 're-bullet-350', make: RE, model: 'Bullet 350', cc: 349 },
  { id: 're-meteor-350', make: RE, model: 'Meteor 350', cc: 349 },
  { id: 're-goan-classic-350', make: RE, model: 'Goan Classic 350', cc: 349 },
  { id: 're-interceptor-650', make: RE, model: 'Interceptor 650', cc: 648 },
  { id: 're-continental-gt-650', make: RE, model: 'Continental GT 650', cc: 648 },
  { id: 're-super-meteor-650', make: RE, model: 'Super Meteor 650', cc: 648 },
  { id: 're-shotgun-650', make: RE, model: 'Shotgun 650', cc: 648 },
  { id: 're-bear-650', make: RE, model: 'Bear 650', cc: 648 },
  { id: 're-classic-650', make: RE, model: 'Classic 650', cc: 648 },
  { id: 'hero-splendor-plus', make: 'Hero', model: 'Splendor+', cc: 97 },
  { id: 'hero-hf-deluxe', make: 'Hero', model: 'HF Deluxe', cc: 97 },
  { id: 'hero-glamour', make: 'Hero', model: 'Glamour', cc: 125 },
  { id: 'hero-xtreme-125r', make: 'Hero', model: 'Xtreme 125R', cc: 125 },
  { id: 'hero-xtreme-160r-4v', make: 'Hero', model: 'Xtreme 160R 4V', cc: 163 },
  { id: 'hero-xpulse-200-4v', make: 'Hero', model: 'Xpulse 200 4V', cc: 200 },
  { id: 'hero-mavrick-440', make: 'Hero', model: 'Mavrick 440', cc: 440 },
  { id: 'hero-karizma-xmr', make: 'Hero', model: 'Karizma XMR', cc: 210 },
  { id: 'honda-shine-100', make: 'Honda', model: 'Shine 100', cc: 99 },
  { id: 'honda-shine-125', make: 'Honda', model: 'Shine 125', cc: 124 },
  { id: 'honda-sp-125', make: 'Honda', model: 'SP 125', cc: 124 },
  { id: 'honda-unicorn', make: 'Honda', model: 'Unicorn', cc: 163 },
  { id: 'honda-hornet-2', make: 'Honda', model: 'Hornet 2.0', cc: 184 },
  { id: 'honda-cb350-hness', make: 'Honda', model: "CB350 H'ness", cc: 348 },
  { id: 'honda-cb350rs', make: 'Honda', model: 'CB350RS', cc: 348 },
  { id: 'honda-activa', make: 'Honda', model: 'Activa', cc: 110 },
  { id: 'bajaj-platina', make: 'Bajaj', model: 'Platina', cc: 102 },
  { id: 'bajaj-pulsar-125', make: 'Bajaj', model: 'Pulsar 125', cc: 125 },
  { id: 'bajaj-pulsar-n160', make: 'Bajaj', model: 'Pulsar N160', cc: 165 },
  { id: 'bajaj-pulsar-ns200', make: 'Bajaj', model: 'Pulsar NS200', cc: 199 },
  { id: 'bajaj-pulsar-n250', make: 'Bajaj', model: 'Pulsar N250', cc: 249 },
  { id: 'bajaj-pulsar-rs200', make: 'Bajaj', model: 'Pulsar RS200', cc: 199 },
  { id: 'bajaj-dominar-400', make: 'Bajaj', model: 'Dominar 400', cc: 373 },
  { id: 'bajaj-avenger', make: 'Bajaj', model: 'Avenger', cc: 160 },
  { id: 'tvs-raider-125', make: 'TVS', model: 'Raider 125', cc: 124 },
  { id: 'tvs-apache-rtr-160-4v', make: 'TVS', model: 'Apache RTR 160 4V', cc: 160 },
  { id: 'tvs-apache-rtr-200-4v', make: 'TVS', model: 'Apache RTR 200 4V', cc: 198 },
  { id: 'tvs-apache-rtr-310', make: 'TVS', model: 'Apache RTR 310', cc: 312 },
  { id: 'tvs-apache-rr-310', make: 'TVS', model: 'Apache RR 310', cc: 312 },
  { id: 'tvs-ronin', make: 'TVS', model: 'Ronin', cc: 225 },
  { id: 'tvs-jupiter', make: 'TVS', model: 'Jupiter', cc: 113 },
  { id: 'tvs-ntorq-125', make: 'TVS', model: 'Ntorq 125', cc: 124 },
  { id: 'yamaha-fz-s', make: 'Yamaha', model: 'FZ-S', cc: 149 },
  { id: 'yamaha-mt-15', make: 'Yamaha', model: 'MT-15', cc: 155 },
  { id: 'yamaha-r15', make: 'Yamaha', model: 'R15', cc: 155 },
  { id: 'suzuki-gixxer', make: 'Suzuki', model: 'Gixxer', cc: 155 },
  { id: 'suzuki-v-strom-sx', make: 'Suzuki', model: 'V-Strom SX', cc: 249 },
  { id: 'suzuki-access-125', make: 'Suzuki', model: 'Access 125', cc: 124 },
  { id: 'ktm-200-duke', make: 'KTM', model: '200 Duke', cc: 199 },
  { id: 'ktm-250-duke', make: 'KTM', model: '250 Duke', cc: 249 },
  { id: 'ktm-390-duke', make: 'KTM', model: '390 Duke', cc: 399 },
  { id: 'ktm-rc-390', make: 'KTM', model: 'RC 390', cc: 373 },
  { id: 'ktm-390-adventure', make: 'KTM', model: '390 Adventure', cc: 399 },
  { id: 'triumph-speed-400', make: 'Triumph', model: 'Speed 400', cc: 398 },
  { id: 'triumph-scrambler-400-x', make: 'Triumph', model: 'Scrambler 400 X', cc: 398 },
  { id: 'hd-x440', make: 'Harley-Davidson', model: 'X440', cc: 440 },
  { id: 'jawa-42', make: 'Jawa', model: '42', cc: 294 },
  { id: 'yezdi-adventure', make: 'Yezdi', model: 'Adventure', cc: 334 },
];

export function catalogBike(id: string | null | undefined): CatalogBike | undefined {
  return id ? BIKE_CATALOG.find((b) => b.id === id) : undefined;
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
