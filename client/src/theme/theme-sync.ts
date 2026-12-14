import type { AccountThemeSettingsDto } from '../generated/relay-contracts';

type ThemeSettingsListener = (settings: AccountThemeSettingsDto) => void;

const listeners = new Set<ThemeSettingsListener>();
const connections = new Set<() => void>();

export function notifyThemeConnected() {
  for (const refresh of connections) refresh();
}

// 非聊天页面不持有聊天连接。仅在前台低频补读，切回或重新握手时及时追平。
export function watchThemeRefresh(refresh: () => void, poll: boolean, win = window, doc = document) {
  let timer: number | undefined;
  const schedule = () => {
    if (doc.hidden || timer !== undefined) return;
    timer = win.setTimeout(() => {
      timer = undefined;
      if (!doc.hidden) refresh();
    }, 150);
  };
  const events = ['focus', 'online', 'pageshow'] as const;
  for (const event of events) win.addEventListener(event, schedule);
  doc.addEventListener('visibilitychange', schedule);
  connections.add(schedule);
  const interval = poll ? win.setInterval(schedule, 60_000) : undefined;
  if (poll) schedule();
  return () => {
    for (const event of events) win.removeEventListener(event, schedule);
    doc.removeEventListener('visibilitychange', schedule);
    connections.delete(schedule);
    win.clearTimeout(timer);
    win.clearInterval(interval);
  };
}

export function publishThemeSettingsUpdate(settings: AccountThemeSettingsDto): void {
  for (const listener of listeners) listener(settings);
}

export function subscribeThemeSettingsUpdates(listener: ThemeSettingsListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
