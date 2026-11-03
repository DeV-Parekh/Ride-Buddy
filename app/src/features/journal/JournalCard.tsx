import { useRouter } from 'expo-router';
import { View } from 'react-native';

import { RIDE_TAGS } from '@/analysis/journal';
import { useFlag, useJournal } from '@/data/hooks';
import { Button } from '@/design/components/Button';
import { Card } from '@/design/components/Card';
import { Chip } from '@/design/components/Chip';
import { Row } from '@/design/components/Layout';
import { Text } from '@/design/components/Text';
import { space } from '@/design/tokens';

/** Summary → Journal (A9): notes preview, tags, photo count, and the two actions. */
export function JournalCard({ rideId }: { rideId: string }) {
  const on = useFlag('journal_share');
  const j = useJournal(on ? rideId : undefined).data;
  const router = useRouter();
  if (!on) return null;
  const tags = RIDE_TAGS.filter((t) => j?.entry.tags.includes(t.key));
  const hasAny = (j?.entry.notes.trim() ?? '') !== '' || tags.length > 0 || (j?.photos.length ?? 0) > 0;
  return (
    <Card title="Journal" testID="summary-journal">
      {hasAny ? (
        <View style={{ gap: space.xs }}>
          {j?.entry.notes.trim() ? (
            <Text tone="text2" numberOfLines={3}>
              {j.entry.notes.trim()}
            </Text>
          ) : null}
          {tags.length > 0 ? (
            <Row wrap>
              {tags.map((t) => (
                <Chip key={t.key} label={t.label} />
              ))}
            </Row>
          ) : null}
          {(j?.photos.length ?? 0) > 0 ? (
            <Text variant="label" tone="text3">
              {j?.photos.length} photo{j?.photos.length === 1 ? '' : 's'} on this phone
            </Text>
          ) : null}
        </View>
      ) : (
        <Text variant="label" tone="text2">
          Add a note, tags (rain, pillion, luggage…) or photos.
        </Text>
      )}
      <Row>
        <View style={{ flex: 1 }}>
          <Button label={hasAny ? 'Edit journal' : 'Add note/photo'} kind="secondary" icon="notebook-edit-outline" onPress={() => router.push({ pathname: '/ride/[rideId]/journal', params: { rideId } })} testID="summary-journal-open" />
        </View>
        <View style={{ flex: 1 }}>
          <Button label="Share card" kind="secondary" icon="share-variant" onPress={() => router.push({ pathname: '/ride/[rideId]/share', params: { rideId } })} testID="summary-share-open" />
        </View>
      </Row>
    </Card>
  );
}
