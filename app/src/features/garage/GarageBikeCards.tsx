import { useRouter } from 'expo-router';
import { View } from 'react-native';

import { documentState } from '@/analysis/maintenance';
import { useBikeGarage, useDocuments, useFlag, useSettings } from '@/data/hooks';
import { Card } from '@/design/components/Card';
import { Banner } from '@/design/components/Layout';
import { Button } from '@/design/components/Button';
import { Icon } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { displayMeasured } from '@/format/confidence';
import { formatKmPerL, formatOdometerKm } from '@/format/garage';

import { DUE_WORD, dueLine } from './dueText';

/**
 * Garage hero additions (A1/A2, features §5): a mileage tile and a care tile for the shown bike, plus one banner when
 * something is due. Fixed two-cell layout (round-5 rule: values never move the layout).
 */
export function GarageBikeCards({ bikeId }: { bikeId: string }) {
  const fuelOn = useFlag('fuel_log');
  const careOn = useFlag('garage_reminders');
  const g = useBikeGarage(fuelOn || careOn ? bikeId : null).data;
  const docs = useDocuments().data ?? [];
  const units = useSettings().data?.units ?? 'metric';
  const router = useRouter();
  if (!fuelOn && !careOn) return null;
  const now = new Date();
  const mileage = g ? displayMeasured('Mileage', g.report.recent, (v) => formatKmPerL(v, units), { nullReason: 'log two full tanks' }) : null;
  const top = g?.items[0];
  const dueItems = careOn && g ? g.items.filter((r) => r.status.state === 'DUE') : [];
  const dueDocs = careOn ? docs.filter((d) => (d.bikeId === bikeId || d.bikeId === null) && documentState(d.expiresOn, now) !== 'OK') : [];
  const openFuel = () => router.push({ pathname: '/garage/[bikeId]/fuel', params: { bikeId } });
  const openCare = () => router.push({ pathname: '/garage/[bikeId]/care', params: { bikeId } });
  return (
    <View style={{ gap: space.sm }}>
      {dueItems.length + dueDocs.length > 0 ? (
        <Banner
          tone="warn"
          icon="wrench"
          title={dueItems.length > 0 ? `${dueItems[0]?.item.label ?? ''} due${dueItems.length + dueDocs.length > 1 ? ` (+${dueItems.length + dueDocs.length - 1} more)` : ''}` : 'A document needs renewal soon'}
          body={dueItems[0] ? dueLine(dueItems[0].status, dueItems[0].last) : undefined}
          action={<Button label="Open care" kind="secondary" onPress={openCare} />}
          testID="garage-due-banner"
        />
      ) : null}
      <View style={{ flexDirection: 'row', gap: space.sm }}>
        {fuelOn ? (
          <Card onPress={openFuel} accessibilityLabel={`Fuel and mileage. ${mileage?.a11y ?? ''}`} style={{ flex: 1, minHeight: 104 }} testID="garage-fuel-tile">
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xxs }}>
              <Icon name="gas-station" tone="accent" size={18} />
              <Text variant="tag" tone="text3">
                Mileage
              </Text>
            </View>
            <Text variant="title" numeric tone={mileage?.muted ? 'text3' : 'text'} numberOfLines={1}>
              {mileage ? `${mileage.text}${mileage.text === '—' ? '' : ` ${mileage.unit}`}` : '—'}
            </Text>
            <Text variant="caption" tone="text3" numberOfLines={1}>
              {mileage?.confidence ? (mileage.sdText ?? mileage.chip ?? '') : (mileage?.chip ?? '')}
            </Text>
          </Card>
        ) : null}
        {careOn ? (
          <Card onPress={openCare} accessibilityLabel="Care and documents" style={{ flex: 1, minHeight: 104 }} testID="garage-care-tile">
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xxs }}>
              <Icon name="wrench-outline" tone="accent" size={18} />
              <Text variant="tag" tone="text3">
                Care
              </Text>
            </View>
            <Text variant="headline" numberOfLines={1}>
              {top && top.status.state !== 'NOT_SET' ? `${DUE_WORD[top.status.state]} · ${top.item.label}` : 'Set up service'}
            </Text>
            <Text variant="caption" tone="text3" numberOfLines={1}>
              {g?.odometer ? `Odometer at least ${formatOdometerKm(g.odometer.atLeastKm)}` : 'Enter your odometer once'}
            </Text>
          </Card>
        ) : null}
      </View>
    </View>
  );
}
