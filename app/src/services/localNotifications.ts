import type { Notifier } from './garageService';

/**
 * Local reminders through expo-notifications (A2). Loaded lazily so a missing native module (Jest, an old build)
 * degrades to "unavailable" instead of crashing; nothing here runs during a recording. Only notifications whose
 * identifier starts with `rb-reminder-` are touched, so the engine's foreground-service notification is never
 * affected. Notifications are local: no push token is requested and nothing leaves the phone.
 */
const PREFIX = 'rb-reminder-';
const CHANNEL = 'reminders';

type NotificationsModule = typeof import('expo-notifications');

let mod: NotificationsModule | null | undefined;
let channelReady = false;

function load(): NotificationsModule | null {
  if (mod !== undefined) return mod;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = require('expo-notifications') as NotificationsModule;
    m.setNotificationHandler({
      handleNotification: () => Promise.resolve({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: false, shouldSetBadge: false }),
    });
    mod = m;
  } catch {
    mod = null;
  }
  return mod;
}

async function ensureChannel(m: NotificationsModule): Promise<void> {
  if (channelReady) return;
  await m.setNotificationChannelAsync(CHANNEL, { name: 'Reminders (service, documents)', importance: m.AndroidImportance.DEFAULT });
  channelReady = true;
}

function status(p: { granted: boolean; canAskAgain: boolean }): 'granted' | 'denied' | 'undetermined' {
  if (p.granted) return 'granted';
  return p.canAskAgain ? 'undetermined' : 'denied';
}

export function createLocalNotifier(): Notifier {
  return {
    async permission() {
      const m = load();
      if (!m) return 'unavailable';
      return status(await m.getPermissionsAsync());
    },
    async request() {
      const m = load();
      if (!m) return 'unavailable';
      return status(await m.requestPermissionsAsync());
    },
    async sync(plans) {
      const m = load();
      if (!m) return;
      const p = await m.getPermissionsAsync();
      if (!p.granted) return;
      await ensureChannel(m);
      const scheduled = await m.getAllScheduledNotificationsAsync();
      const want = new Map(plans.map((x) => [`${PREFIX}${x.id}`, x]));
      for (const s of scheduled) {
        if (s.identifier.startsWith(PREFIX) && !want.has(s.identifier)) await m.cancelScheduledNotificationAsync(s.identifier);
      }
      const have = new Set(scheduled.map((s) => s.identifier));
      for (const [identifier, x] of want) {
        if (have.has(identifier)) continue;
        await m.scheduleNotificationAsync({
          identifier,
          content: { title: x.title, body: x.body, data: { source: 'rb-reminder' } },
          trigger: { type: m.SchedulableTriggerInputTypes.DATE, date: x.at, channelId: CHANNEL },
        });
      }
    },
    async showNow(title, body) {
      const m = load();
      if (!m) return;
      const p = await m.getPermissionsAsync();
      if (!p.granted) return;
      await ensureChannel(m);
      await m.scheduleNotificationAsync({ identifier: `${PREFIX}now-${Date.now()}`, content: { title, body, data: { source: 'rb-reminder' } }, trigger: null });
    },
  };
}
