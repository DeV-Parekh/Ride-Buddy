import { useFont, type SkFont } from '@shopify/react-native-skia';

const INTER_SEMIBOLD = require('../../../assets/fonts/Inter-SemiBold.ttf') as number;

/** Axis-label font for Skia charts (Skia needs a TTF; system fonts are not used). */
export function useChartFont(size = 12): SkFont | null {
  return useFont(INTER_SEMIBOLD, size);
}
