import { Canvas, Path, Skia } from '@shopify/react-native-skia';
import { forwardRef } from 'react';
import { View } from 'react-native';

import type { ShareCardModel } from '@/analysis/journal';
import { makeProjector } from '@/analysis/route';
import { useTheme } from '@/design/theme';
import { slant, space } from '@/design/tokens';
import { Text } from '@/design/components/Text';

export const CARD_W = 360;
export const CARD_H = 450;
const ROUTE_H = 190;

/**
 * The share image (A9): fixed 360 × 450 dp cells so the layout never moves with the values (round-5 rule). No speed,
 * ever; route ends trimmed; every value keeps its confidence note. The same view is the preview and the PNG.
 */
export const ShareCard = forwardRef<View, { model: ShareCardModel }>(function ShareCard({ model }, ref) {
  const { colors } = useTheme();
  const all = model.route?.flat() ?? [];
  const project = makeProjector(all, CARD_W - 2 * space.md, ROUTE_H, 10);
  let path = null;
  if (project && model.route) {
    const b = Skia.PathBuilder.Make();
    for (const part of model.route) {
      part.forEach((p, i) => {
        const q = project(p);
        if (i === 0) b.moveTo(q.x, q.y);
        else b.lineTo(q.x, q.y);
      });
    }
    path = b.build();
  }
  return (
    <View
      ref={ref}
      collapsable={false}
      testID="share-card"
      style={{ width: CARD_W, height: CARD_H, backgroundColor: colors.bg, borderColor: colors.accent, borderWidth: 2, padding: space.md, gap: space.xs, overflow: 'hidden' }}
    >
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text variant="tag" tone="accent">
          Ride Buddy
        </Text>
        <Text variant="caption" tone="text3" numberOfLines={1}>
          {model.dateText}
        </Text>
      </View>
      <Text variant="headline" weight="700" numberOfLines={1}>
        {model.title}
      </Text>
      <View style={{ height: ROUTE_H, borderRadius: 4, backgroundColor: colors.surface1, justifyContent: 'center', alignItems: 'center' }}>
        {path ? (
          <Canvas style={{ width: CARD_W - 2 * space.md, height: ROUTE_H }}>
            <Path path={path} style="stroke" strokeWidth={4} color={colors.accent} strokeJoin="round" strokeCap="round" />
          </Canvas>
        ) : (
          <Text variant="label" tone="text3">
            {model.routeNote}
          </Text>
        )}
      </View>
      {path ? (
        <Text variant="caption" tone="text3">
          {model.routeNote}
        </Text>
      ) : null}
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', rowGap: space.xs }}>
        {model.stats.map((s) => (
          <View key={s.label} style={{ width: '50%', height: 52 }}>
            <Text variant="caption" tone="text2">
              {s.label}
            </Text>
            <Text variant="headline" weight="700" numeric numberOfLines={1}>
              {s.value}
              {s.unit ? ` ${s.unit}` : ''}
            </Text>
            {s.note ? (
              <Text variant="caption" tone="text3" numberOfLines={1}>
                {s.note}
              </Text>
            ) : null}
          </View>
        ))}
      </View>
      {model.styleTitle ? (
        <View style={{ position: 'absolute', left: space.md, bottom: space.md, paddingHorizontal: space.sm, paddingVertical: 2, backgroundColor: colors.accent, transform: [{ skewX: `${slant}deg` }] }}>
          <Text variant="label" weight="700" tone="onAccent" style={{ transform: [{ skewX: `${-slant}deg` }] }}>
            {model.styleTitle}
          </Text>
        </View>
      ) : null}
    </View>
  );
});
