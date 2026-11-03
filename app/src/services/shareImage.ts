import { ImageFormat, makeImageFromView } from '@shopify/react-native-skia';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import type { RefObject } from 'react';
import type { View } from 'react-native';

/**
 * Renders a view to PNG on the device with react-native-skia's `makeImageFromView` (already a dependency: no
 * view-shot needed) and opens the Android share sheet. The file goes to the cache folder and is replaced each time.
 */
export async function shareViewAsPng(ref: RefObject<View | null>, fileBase: string): Promise<'shared' | 'unavailable'> {
  const image = await makeImageFromView(ref);
  if (!image) throw new Error('Could not draw the share card');
  const b64 = image.encodeToBase64(ImageFormat.PNG, 100);
  const file = new File(Paths.cache, `${fileBase.replace(/[^A-Za-z0-9-]/g, '-')}.png`);
  if (file.exists) file.delete();
  file.write(b64, { encoding: 'base64' });
  if (!(await Sharing.isAvailableAsync())) return 'unavailable';
  await Sharing.shareAsync(file.uri, { mimeType: 'image/png', dialogTitle: 'Share ride card' });
  return 'shared';
}
