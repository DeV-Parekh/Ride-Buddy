import { useFont, type SkFont } from '@shopify/react-native-skia';

const TITILLIUM_SEMIBOLD = require('../../../assets/fonts/TitilliumWeb-SemiBold.ttf') as number;

/** Axis-label font for Skia charts (Skia needs a TTF; system fonts are not used). */
export function useChartFont(size = 12): SkFont | null {
  return useFont(TITILLIUM_SEMIBOLD, size);
}
