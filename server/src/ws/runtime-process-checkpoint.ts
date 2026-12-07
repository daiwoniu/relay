import type { RuntimeTurnItem, SessionRuntime } from '../engine/runtime.js';
import { compactProcessItemsForStorage } from '../messages/storage.js';
import { TURN_PROCESS_CHECKPOINT_BYTES, TURN_PROCESS_CHECKPOINT_ENTRIES,
  type TurnProcessSnapshot } from '../storage/turn-process-snapshot.js';
import { VISIBLE_ITEM_TYPES } from './frontend-protocol.js';

function joinRecoveredEntries<T>(saved: T[], current: T[], key: (entry: T) => string): T[] {
  const live = new Map(current.map(entry => [key(entry), entry]));
  const before = new Map<string, T[]>();
  let lastAnchor: string | undefined;
  let pending: T[] = [];
  for (const entry of saved) {
    const id = key(entry);
    if (live.has(id)) {
      lastAnchor = id;
      if (pending.length) before.set(id, pending);
      pending = [];
    } else pending.push(entry);
  }
  // Put recovered-only entries next to surviving entries while preferring current versions.
  const merged = [...live].flatMap(([id, entry]) => [
    ...(before.get(id) ?? []), entry, ...(id === lastAnchor ? pending : []),
  ]);
  return lastAnchor === undefined ? [...pending, ...merged] : merged;
}

export function collectRuntimeItems(runtime: SessionRuntime, current: RuntimeTurnItem[] = runtime.turnItems): RuntimeTurnItem[] {
  const saved = runtime.recoveredProcess?.items;
  return saved ? joinRecoveredEntries(saved, current, item => item.id) : current;
}

/** Used by both checkpoints and terminal messages. Recovered entries stay out of the live stream. */
export function collectRuntimeProcess(runtime: SessionRuntime) {
  const items = collectRuntimeItems(runtime, runtime.turnItems.filter(item => VISIBLE_ITEM_TYPES.has(item.type)));
  if (!runtime.recoveredProcess) return { timeline: runtime.processTimeline, items };
  return {
    timeline: joinRecoveredEntries(runtime.recoveredProcess.timeline, runtime.processTimeline, entry => `${entry.type}:${entry.itemId}`),
    items,
  };
}

export function snapshotRuntimeProcess(runtime: SessionRuntime) {
  if (!runtime.currentTurnId) return null;
  const process = collectRuntimeProcess(runtime);
  const snapshot: TurnProcessSnapshot = { timeline: [], items: [] };
  const itemsById = new Map(process.items.map(item => [item.id, item]));
  let remaining = TURN_PROCESS_CHECKPOINT_BYTES - 1024;
  for (const entry of process.timeline.slice(-TURN_PROCESS_CHECKPOINT_ENTRIES).reverse()) {
    const item = entry.type === 'operation' ? itemsById.get(entry.itemId) : undefined;
    const [compactItem] = item ? compactProcessItemsForStorage([item]) : [];
    if (entry.type === 'operation' && !compactItem) continue;
    const compactEntry = entry.type === 'narrative' && entry.content.length > 16 * 1024
      ? { ...entry, content: `…${entry.content.slice(-16 * 1024)}` } : entry;
    const bytes = Buffer.byteLength(JSON.stringify(compactEntry)) +
      (compactItem ? Buffer.byteLength(JSON.stringify(compactItem)) : 0) + 2;
    if (bytes > remaining) continue;
    remaining -= bytes;
    snapshot.timeline.push(compactEntry);
    if (compactItem) snapshot.items.push(compactItem);
  }
  if (!snapshot.timeline.length) return null;
  snapshot.timeline.reverse();
  snapshot.items.reverse();
  return { turnId: runtime.currentTurnId, snapshot };
}
