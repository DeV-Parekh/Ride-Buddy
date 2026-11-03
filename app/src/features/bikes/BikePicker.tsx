import { useState } from 'react';
import { Pressable, TextInput, View } from 'react-native';

import { BIKE_CATALOG, groupByMake, searchCatalog, type CatalogBike } from '@/data/bikeCatalog';
import type { BikeInput } from '@/data/repositories/bikeRepository';
import { Button } from '@/design/components/Button';
import { Icon } from '@/design/components/Icon';
import { Text } from '@/design/components/Text';
import { useTheme } from '@/design/theme';
import { fonts, radius, space, touch } from '@/design/tokens';

function Field({ label, value, onChangeText, placeholder, keyboardType, testID, maxLength }: { label: string; value: string; onChangeText: (t: string) => void; placeholder?: string; keyboardType?: 'default' | 'number-pad' | 'decimal-pad'; testID?: string; maxLength?: number }) {
  const { colors } = useTheme();
  return (
    <View style={{ gap: space.xxs }}>
      <Text variant="label" tone="text2">
        {label}
      </Text>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.text3}
        keyboardType={keyboardType ?? 'default'}
        accessibilityLabel={label}
        testID={testID}
        maxLength={maxLength}
        style={{ minHeight: touch.min, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, color: colors.text, paddingHorizontal: space.sm, fontSize: 16, fontFamily: fonts.body }}
      />
    </View>
  );
}

export { Field as TextField };

/**
 * Bike chooser (research §7.1): search over the popular-in-India catalogue grouped by make, or type any make/model.
 * Then optional year and nickname. Calls `onSave` with a `BikeInput`.
 */
export function BikePicker({ initial, onSave, saveLabel = 'Save bike', busy }: { initial?: Partial<BikeInput>; onSave: (b: BikeInput) => void; saveLabel?: string; busy?: boolean }) {
  const { colors } = useTheme();
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<CatalogBike | null>(() => (initial?.catalogId ? BIKE_CATALOG.find((b) => b.id === initial.catalogId) ?? null : null));
  const [custom, setCustom] = useState(initial?.catalogId == null && initial?.make ? { make: initial.make, model: initial.model ?? '' } : null);
  const [year, setYear] = useState(initial?.year != null ? String(initial.year) : '');
  const [nickname, setNickname] = useState(initial?.nickname ?? '');
  const [error, setError] = useState<string | null>(null);

  const chosen = picked ? { make: picked.make, model: picked.model } : custom;
  const results = groupByMake(searchCatalog(query));

  const save = () => {
    if (!chosen || chosen.make.trim() === '' || chosen.model.trim() === '') {
      setError('Choose a bike from the list or type its make and model.');
      return;
    }
    const y = year.trim() === '' ? null : Number(year);
    const maxYear = new Date().getFullYear() + 1;
    if (y !== null && (!Number.isInteger(y) || y < 1950 || y > maxYear)) {
      setError(`Year must be between 1950 and ${maxYear}.`);
      return;
    }
    setError(null);
    onSave({
      ...(initial?.id ? { id: initial.id } : {}),
      make: chosen.make,
      model: chosen.model,
      variant: initial?.variant ?? null,
      year: y,
      nickname: nickname.trim() === '' ? null : nickname.trim(),
      catalogId: picked?.id ?? null,
    });
  };

  if (chosen) {
    return (
      <View style={{ gap: space.md }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.accent }}>
          <Icon name="motorbike" tone="accent" size={32} />
          <View style={{ flex: 1 }}>
            <Text variant="headline">{chosen.model || 'Model'}</Text>
            <Text variant="label" tone="text2">
              {chosen.make}
            </Text>
          </View>
          <Button
            label="Change"
            kind="ghost"
            onPress={() => {
              setPicked(null);
              setCustom(null);
            }}
          />
        </View>
        {custom ? (
          <>
            <Field label="Make" value={custom.make} onChangeText={(t) => setCustom({ ...custom, make: t })} placeholder="e.g. Royal Enfield" testID="bike-make" maxLength={40} />
            <Field label="Model" value={custom.model} onChangeText={(t) => setCustom({ ...custom, model: t })} placeholder="e.g. Guerrilla 450" testID="bike-model" maxLength={60} />
          </>
        ) : null}
        <Field label="Year (optional)" value={year} onChangeText={(t) => setYear(t.replace(/[^0-9]/g, ''))} keyboardType="number-pad" placeholder="2026" testID="bike-year" maxLength={4} />
        <Field label="Nickname (optional)" value={nickname} onChangeText={setNickname} placeholder="e.g. Gorilla" testID="bike-nickname" maxLength={30} />
        {error ? <Text tone="danger">{error}</Text> : null}
        <Button label={saveLabel} onPress={save} busy={busy === true} testID="bike-save" />
      </View>
    );
  }

  return (
    <View style={{ gap: space.sm }}>
      <Field label="Search your bike" value={query} onChangeText={setQuery} placeholder="e.g. Guerrilla, Pulsar, Classic" testID="bike-search" />
      <Pressable
        onPress={() => setCustom({ make: '', model: query.trim() })}
        accessibilityRole="button"
        accessibilityLabel="My bike is not listed, type it"
        style={{ minHeight: touch.min, flexDirection: 'row', alignItems: 'center', gap: space.xs }}
      >
        <Icon name="pencil" tone="accent" />
        <Text tone="accent" weight="600">
          Not listed? Type make and model
        </Text>
      </Pressable>
      {results.length === 0 ? (
        <Text tone="text2">No match in the list — use “Type make and model”.</Text>
      ) : (
        results.map((g) => (
          <View key={g.make} style={{ gap: space.xxs }}>
            <Text variant="label" tone="text3" weight="700" style={{ marginTop: space.xs }}>
              {g.make.toUpperCase()}
            </Text>
            {g.bikes.map((b) => (
              <Pressable
                key={b.id}
                onPress={() => setPicked(b)}
                accessibilityRole="button"
                accessibilityLabel={`${b.make} ${b.model}`}
                testID={`bike-${b.id}`}
                style={({ pressed }) => ({ minHeight: touch.min, justifyContent: 'center', paddingHorizontal: space.sm, borderRadius: radius.sm, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}
              >
                <Text weight="600">
                  {b.model}
                  {b.cc !== undefined ? (
                    <Text variant="label" tone="text3">
                      {'  '}
                      {b.cc} cc
                    </Text>
                  ) : null}
                </Text>
              </Pressable>
            ))}
          </View>
        ))
      )}
    </View>
  );
}
