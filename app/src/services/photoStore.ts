import { Directory, File, Paths } from 'expo-file-system';

/**
 * Journal photos live in the app's private document folder (`journal/<rideId>/<id>.jpg`) and never leave the phone
 * in v1 (A9). Picking uses the Android photo picker (no storage permission); the camera asks for its permission only
 * when the rider taps "Take photo". expo-image-picker is loaded lazily, so screens degrade when it is unavailable.
 */
export interface PickedPhoto {
  uri: string;
  width: number | null;
  height: number | null;
  exif: Record<string, unknown> | null;
}

export interface PhotoStore {
  pick(source: 'library' | 'camera'): Promise<PickedPhoto | null>;
  /** Copies a picked photo into the ride's folder; returns the stored file name. */
  keep(rideId: string, photoId: string, picked: PickedPhoto): Promise<string>;
  uriOf(rideId: string, fileName: string): string;
  remove(rideId: string, fileName: string): void;
  removeRide(rideId: string): void;
  /** Deletes photo folders of rides that no longer exist. */
  purgeOrphans(keepRideIds: ReadonlySet<string>): number;
}

type PickerModule = typeof import('expo-image-picker');

function picker(): PickerModule | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('expo-image-picker') as PickerModule;
  } catch {
    return null;
  }
}

const SAFE = /^[A-Za-z0-9._-]+$/;
const root = () => new Directory(Paths.document, 'journal');

export function createPhotoStore(): PhotoStore {
  return {
    async pick(source) {
      const p = picker();
      if (!p) throw new Error('Photos are not available in this build');
      if (source === 'camera') {
        const perm = await p.requestCameraPermissionsAsync();
        if (!perm.granted) throw new Error('Camera permission was not given');
      }
      const opts = { mediaTypes: ['images' as const], quality: 0.8, exif: true, allowsEditing: false };
      const res = source === 'camera' ? await p.launchCameraAsync(opts) : await p.launchImageLibraryAsync(opts);
      if (res.canceled) return null;
      const a = res.assets[0];
      if (!a) return null;
      return { uri: a.uri, width: a.width || null, height: a.height || null, exif: (a.exif as Record<string, unknown> | null | undefined) ?? null };
    },
    async keep(rideId, photoId, picked) {
      if (!SAFE.test(rideId) || !SAFE.test(photoId)) throw new Error('Invalid id');
      const dir = new Directory(root(), rideId);
      if (!dir.exists) dir.create({ intermediates: true });
      const name = `${photoId}.jpg`;
      await new File(picked.uri).copy(new File(dir, name));
      return name;
    },
    uriOf(rideId, fileName) {
      return new File(root(), rideId, fileName).uri;
    },
    remove(rideId, fileName) {
      if (!SAFE.test(rideId) || !SAFE.test(fileName)) return;
      const f = new File(root(), rideId, fileName);
      if (f.exists) f.delete();
    },
    removeRide(rideId) {
      if (!SAFE.test(rideId)) return;
      const d = new Directory(root(), rideId);
      if (d.exists) d.delete();
    },
    purgeOrphans(keep) {
      const r = root();
      if (!r.exists) return 0;
      let n = 0;
      for (const entry of r.list()) {
        if (entry instanceof Directory && !keep.has(entry.name)) {
          entry.delete();
          n++;
        }
      }
      return n;
    },
  };
}
