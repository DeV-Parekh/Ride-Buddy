/**
 * @jest-environment @shopify/react-native-skia/jestEnv.js
 */
import { Slot } from 'expo-router';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';
import { Text } from 'react-native';

import CareScreen from '@/features/garage/CareScreen';
import DocumentsScreen from '@/features/garage/DocumentsScreen';
import FuelScreen from '@/features/garage/FuelScreen';
import HomeScreen from '@/features/home/HomeScreen';
import JournalScreen from '@/features/journal/JournalScreen';
import ShareCardScreen from '@/features/journal/ShareCardScreen';
import SummaryScreen from '@/features/summary/SummaryScreen';
import { fixtureRideResult } from '@/test/fixtures';
import { collectText, createTestApp, eventually, type TestApp } from '@/test/renderHelpers';

jest.mock('@/services/shareImage', () => ({ shareViewAsPng: jest.fn(() => Promise.resolve('shared')) }));

function routes(app: TestApp) {
  const { Wrapper } = app;
  return {
    _layout: {
      default: () => (
        <Wrapper>
          <Slot />
        </Wrapper>
      ),
    },
    index: HomeScreen,
    'garage/[bikeId]/fuel': FuelScreen,
    'garage/[bikeId]/care': CareScreen,
    'garage/documents': DocumentsScreen,
    'ride/[rideId]/index': SummaryScreen,
    'ride/[rideId]/journal': JournalScreen,
    'ride/[rideId]/share': ShareCardScreen,
    'ride/[rideId]/analysis': () => <Text>analysis</Text>,
    'ride/[rideId]/map': () => <Text>map</Text>,
    'ride/start': () => <Text>start</Text>,
    'settings/battery': () => <Text>battery</Text>,
    history: () => <Text>history</Text>,
  };
}

async function seedBike(app: TestApp) {
  return app.services.bikes.upsert({ make: 'Royal Enfield', model: 'Guerrilla 450', variant: null, year: 2026, nickname: null, catalogId: 're-guerrilla-450' });
}

const allText = () => collectText(screen.toJSON());

/** Every string rendered inside one element. */
function textOf(node: { children: readonly unknown[] }): string {
  return node.children.map((c) => (typeof c === 'string' ? c : typeof c === 'object' && c !== null && 'children' in c ? textOf(c as { children: readonly unknown[] }) : '')).join(' ');
}

describe('A1/A2 Garage cards', () => {
  it('shows the mileage and care tiles for the bike, honest before any data', async () => {
    const app = await createTestApp();
    await seedBike(app);
    await renderRouter(routes(app), { initialUrl: '/' });
    expect(await screen.findByTestId('garage-fuel-tile')).toBeTruthy();
    expect(screen.getByTestId('garage-care-tile')).toBeTruthy();
    await eventually(() => expect(screen.getByText('log two full tanks')).toBeTruthy());
    expect(screen.getByText('Set up service')).toBeTruthy();
    app.db.close();
  });

  it('hides them when the flags are off', async () => {
    const app = await createTestApp();
    await seedBike(app);
    jest.spyOn(app.services.flags, 'isOn').mockImplementation((k) => k !== 'fuel_log' && k !== 'garage_reminders');
    await renderRouter(routes(app), { initialUrl: '/' });
    expect(await screen.findByTestId('home')).toBeTruthy();
    expect(screen.queryByTestId('garage-fuel-tile')).toBeNull();
    app.db.close();
  });
});

describe('A1 Fuel screen', () => {
  it('logs two full fills with odometer and shows km/L with ≈ and ± (one tank = medium)', async () => {
    const app = await createTestApp();
    const bikeId = await seedBike(app);
    await app.services.garage.saveFuel({ bikeId, filledAt: '2026-10-01T08:00:00Z', litres: 9, priceTotal: 950, isFull: true, odometerKm: 4000, odometerResolutionKm: 1 });
    await renderRouter(routes(app), { initialUrl: `/garage/${bikeId}/fuel` });
    expect(await screen.findByTestId('fuel-screen')).toBeTruthy();
    await fireEvent.press(await screen.findByTestId('fuel-add-toggle'));
    await fireEvent.changeText(screen.getByTestId('fuel-litres'), '10');
    await fireEvent.changeText(screen.getByTestId('fuel-price'), '1050');
    await fireEvent.changeText(screen.getByTestId('fuel-odo'), '4350');
    await fireEvent.changeText(screen.getByTestId('fuel-date'), '2026-10-09');
    await fireEvent.press(screen.getByTestId('fuel-save'));
    await eventually(async () => expect(await app.services.garage.listFuel(bikeId)).toHaveLength(2));
    await eventually(() => expect(screen.getAllByText('≈35.0').length).toBeGreaterThan(0));
    expect(allText()).toMatch(/◐ medium/);
    expect(allText()).toMatch(/± \d\.\d km\/L/);
    expect(allText()).toMatch(/odometer \(not calibrated yet\)/);
    expect(screen.getByTestId('fuel-calibration')).toBeTruthy();
    expect(allText()).toMatch(/Not enough data yet/);
    app.db.close();
  });

  it('refuses a fill without litres', async () => {
    const app = await createTestApp();
    const bikeId = await seedBike(app);
    await renderRouter(routes(app), { initialUrl: `/garage/${bikeId}/fuel` });
    await fireEvent.press(await screen.findByTestId('fuel-add-toggle'));
    await fireEvent.press(screen.getByTestId('fuel-save'));
    expect(await screen.findByText('Enter the litres added.')).toBeTruthy();
    expect(await app.services.garage.listFuel(bikeId)).toHaveLength(0);
    app.db.close();
  });
});

describe('A2 Care screen', () => {
  it('shows generic items as not set, saves an odometer reading as a lower bound, and records a service', async () => {
    const app = await createTestApp();
    const bikeId = await seedBike(app);
    await renderRouter(routes(app), { initialUrl: `/garage/${bikeId}/care` });
    expect(await screen.findByTestId('care-screen')).toBeTruthy();
    await eventually(() => expect(screen.getByTestId('care-item-ENGINE_OIL')).toBeTruthy());
    expect(allText()).toMatch(/generic — check your owner’s manual/);
    await fireEvent.changeText(screen.getByTestId('care-odo-input'), '4120');
    await fireEvent.press(screen.getByTestId('care-odo-save'));
    await eventually(() => expect(screen.getByTestId('care-odo-value')).toBeTruthy());
    expect(collectText(screen.getByTestId('care-odo-value').props.children)).toMatch(/at least\s+4,120 km/);
    await fireEvent.press(screen.getByTestId('care-item-ENGINE_OIL'));
    await fireEvent.press(screen.getByTestId('care-done'));
    await eventually(async () => expect(await app.services.garage.listEvents(bikeId)).toHaveLength(1));
    await eventually(() => expect(allText()).toMatch(/in at most 5,000 km · in 365 days/));
    app.db.close();
  });
});

describe('A2 Documents', () => {
  it('adds a licence expiry and validates the date format', async () => {
    const app = await createTestApp();
    await renderRouter(routes(app), { initialUrl: '/garage/documents' });
    await fireEvent.press(await screen.findByTestId('docs-add'));
    await fireEvent.changeText(screen.getByTestId('docs-expiry'), '31/03/2030');
    await fireEvent.press(screen.getByTestId('docs-save'));
    expect(await screen.findByText(/YYYY-MM-DD, as printed/)).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('docs-expiry'), '2030-03-31');
    await fireEvent.press(screen.getByTestId('docs-save'));
    await eventually(async () => expect((await app.services.garage.listDocuments())[0]).toMatchObject({ kind: 'LICENCE', expiresOn: '2030-03-31' }));
    await eventually(() => expect(allText()).toMatch(/Valid until 2030-03-31/));
    app.db.close();
  });
});

describe('A9 Journal and share card', () => {
  it('summary has a journal card; tags and notes save; the share card has no speed', async () => {
    const app = await createTestApp();
    const bikeId = await seedBike(app);
    const r = fixtureRideResult('pocket-twisty');
    await app.services.rides.saveRideResult(r, { bikeId, isSelfTest: false });
    const id = r.summary.rideId;
    await renderRouter(routes(app), { initialUrl: `/ride/${id}` });
    expect(await screen.findByTestId('summary-journal')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('summary-journal-open'));
    expect(await screen.findByTestId('journal-screen')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('journal-notes'), 'Ghat road, light drizzle');
    await fireEvent.press(screen.getByTestId('journal-tag-rain'));
    await fireEvent.press(screen.getByTestId('journal-save'));
    await eventually(async () => expect(await app.services.journal.get(id)).toMatchObject({ notes: 'Ghat road, light drizzle', tags: ['rain'] }));
    expect(screen.getByTestId('journal-tripmeter')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('journal-photo-library'));
    await eventually(async () => expect(await app.services.journal.listPhotos(id)).toHaveLength(1));

    await fireEvent.press(screen.getByTestId('journal-share'));
    expect(await screen.findByTestId('share-card')).toBeTruthy();
    const card = textOf(screen.getByTestId('share-card'));
    expect(card).not.toMatch(/speed|km\/h|mph/i);
    expect(card).toMatch(/Max bike lean/);
    expect(card).toMatch(/est\. ±/);
    expect(card).toMatch(/Start and end hidden \(500 m\)/);
    await act(async () => {
      await fireEvent.press(screen.getByTestId('share-go'));
    });
    const { shareViewAsPng } = jest.requireMock<{ shareViewAsPng: jest.Mock }>('@/services/shareImage');
    expect(shareViewAsPng).toHaveBeenCalled();
    app.db.close();
  });
});
