import { useQueryClient } from '@tanstack/react-query';
import { Stack } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { DOCUMENT_LABEL, DOCUMENT_REMINDER_DAYS, daysUntil, documentState, parseLocalDate, type DocumentKind } from '@/analysis/maintenance';
import { useBikes, useDocuments, useFlag } from '@/data/hooks';
import { qk } from '@/data/queryClient';
import { bikeLabel } from '@/data/repositories/bikeRepository';
import type { DocumentRecord } from '@/data/repositories/garageRepository';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Divider, EmptyState, ListRow, Segmented } from '@/design/components/Layout';
import { Screen } from '@/design/components/Screen';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';
import { TextField } from '@/features/bikes/BikePicker';
import { useServices } from '@/services/ServicesProvider';

import { DUE_TONE } from './dueText';
import { NotificationPermissionRow } from './NotificationPermissionRow';
import { useResyncReminders } from './ReminderHost';

const BIKE_KINDS: DocumentKind[] = ['INSURANCE', 'PUC', 'RC', 'OTHER'];

export function expiryLine(d: DocumentRecord, now: Date): string {
  const n = daysUntil(d.expiresOn, now);
  if (n == null) return d.expiresOn;
  if (n < 0) return `Expired ${-n} day${n === -1 ? '' : 's'} ago (${d.expiresOn})`;
  if (n === 0) return `Expires today (${d.expiresOn})`;
  return `Valid until ${d.expiresOn} · ${n} day${n === 1 ? '' : 's'} left`;
}

/**
 * Document expiries (A2, features §3.4): the rider enters the dates; no validity rules or fines are hard-coded
 * (sources conflict). Reminders at 30, 7 and 1 days and on the day, 09:00 local. No document numbers or photos are
 * stored. `bikeId` null = rider documents (licence).
 */
export function DocumentsCard({ bikeId }: { bikeId: string | null }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const docs = (useDocuments().data ?? []).filter((d) => d.bikeId === bikeId);
  const [adding, setAdding] = useState(false);
  const now = new Date();
  return (
    <Card title={bikeId ? 'Bike documents' : 'Your documents'} testID={bikeId ? 'docs-bike' : 'docs-rider'}>
      {docs.length === 0 ? <Text tone="text2">{bikeId ? 'Add insurance, PUC and RC expiry dates to get a reminder before they lapse.' : 'Add your driving licence expiry date.'}</Text> : null}
      {docs.map((d, i) => {
        const st = documentState(d.expiresOn, now);
        return (
          <View key={d.id}>
            {i > 0 ? <Divider /> : null}
            <ListRow
              title={d.label?.trim() || DOCUMENT_LABEL[d.kind]}
              subtitle={expiryLine(d, now)}
              right={
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.xxs }}>
                  <Chip label={st === 'DUE' ? 'Expired' : st === 'SOON' ? 'Soon' : 'OK'} tone={DUE_TONE[st]} />
                  <Button
                    label="Delete"
                    kind="ghost"
                    onPress={() =>
                      void garage.deleteDocument(d.id).then(async () => {
                        await qc.invalidateQueries({ queryKey: qk.documents });
                        resync();
                      })
                    }
                  />
                </View>
              }
            />
          </View>
        );
      })}
      {adding ? <DocumentForm bikeId={bikeId} onDone={() => setAdding(false)} /> : <Button label="Add expiry date" kind="secondary" icon="calendar-plus" onPress={() => setAdding(true)} testID="docs-add" />}
      <Text variant="caption" tone="text3">
        Reminders {DOCUMENT_REMINDER_DAYS.filter((x) => x > 0).join(', ')} days before and on the day. Stored only on this phone; keep the
        documents themselves in DigiLocker or mParivahan.
      </Text>
    </Card>
  );
}

function DocumentForm({ bikeId, onDone }: { bikeId: string | null; onDone: () => void }) {
  const { garage } = useServices();
  const qc = useQueryClient();
  const resync = useResyncReminders();
  const [kind, setKind] = useState<DocumentKind>(bikeId ? 'INSURANCE' : 'LICENCE');
  const [expires, setExpires] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (!parseLocalDate(expires)) {
      setError('Enter the expiry date as YYYY-MM-DD, as printed on the document.');
      return;
    }
    try {
      await garage.saveDocument({ bikeId, kind, label: label.trim() || null, expiresOn: expires.trim() });
      await qc.invalidateQueries({ queryKey: qk.documents });
      resync();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <View style={{ gap: space.xs }} testID="docs-form">
      {bikeId ? (
        <Segmented options={BIKE_KINDS.map((k) => ({ value: k, label: k === 'INSURANCE' ? 'Insurance' : k === 'OTHER' ? 'Other' : k }))} value={kind} onChange={setKind} testID="docs-kind" />
      ) : (
        <Segmented
          options={[
            { value: 'LICENCE', label: 'Licence' },
            { value: 'OTHER', label: 'Other' },
          ]}
          value={kind}
          onChange={setKind}
        />
      )}
      {kind === 'OTHER' ? <TextField label="Name" value={label} onChangeText={setLabel} maxLength={40} /> : null}
      <TextField label="Valid until (YYYY-MM-DD)" value={expires} onChangeText={setExpires} maxLength={10} placeholder="2027-03-31" testID="docs-expiry" />
      {error ? <Text tone="danger">{error}</Text> : null}
      <Button label="Save" onPress={() => void save()} testID="docs-save" />
    </View>
  );
}

/** Rider tab → Documents & reminders: licence plus every bike's documents. */
export default function DocumentsScreen() {
  const on = useFlag('garage_reminders');
  const bikes = useBikes().data ?? [];
  if (!on) {
    return (
      <Screen header>
        <EmptyState icon="file-document-outline" title="Reminders are off" body="This feature is turned off in this build." />
      </Screen>
    );
  }
  return (
    <Screen header testID="documents-screen">
      <Stack.Screen options={{ title: 'Documents' }} />
      <DocumentsCard bikeId={null} />
      {bikes.map((b) => (
        <View key={b.id} style={{ gap: space.xs }}>
          <Text variant="tag" tone="text3">
            {bikeLabel(b)}
          </Text>
          <DocumentsCard bikeId={b.id} />
        </View>
      ))}
      <NotificationPermissionRow />
    </Screen>
  );
}
