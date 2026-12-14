import fs from 'node:fs';
import path from 'node:path';
import type { EngineConnection, EngineConnectionOptions, EngineTurnItem } from '../engine/adapter.js';
import { randomUUID } from 'node:crypto';
import { createEngineEventEmitter, matchesLiveTurn } from '../engine/events.js';
import type { EngineId } from '../engine/types.js';
import type { ChangedFile } from './changed-files.js';

interface Probe { absolute: string; relative: string; before: string | null; conflict: boolean }
const active = new Map<string, Set<Probe>>();
const key = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;

function stamp(file: string) {
  try {
    const stat = fs.lstatSync(file, { bigint: true });
    return stat.isFile() && stat.nlink === 1n ? [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/') : undefined;
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined; }
}

// Only literal destinations of one simple command. Never evaluate shell expressions.
function destinations(command: string): string[] {
  if (command.length > 4096) return [];
  const line = command.trim().replace(/^(?:[^"\r\n]*\\)?(?:pwsh|powershell)(?:\.exe)?\s+(?:-NoProfile\s+)?-Command\s+"([^"]+)"$/i,'$1');
  if (/[;&|$\x60*?\r\n]/.test(line)) return [];
  const words = line.match(/'[^']*'|"[^"]*"|[^\s'"]+/g);
  if (!words || words.join(' ') !== line) return [];
  const args = words.map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
  const cmd = args.shift()!.toLowerCase();
  if (/^(?:set-content|add-content|new-item|remove-item|out-file)$/.test(cmd)) {
    if (/^-(?:path|literalpath|filepath)$/i.test(args[0])) args.shift();
    return args[0] && !args[0].startsWith('-') ? [args[0]] : [];
  }
  if (/^(?:cp|mv|copy-item|move-item)$/.test(cmd)) {
    if (/^-(?:literalpath|path)$/i.test(args[0])) args.shift();
    if (/^-destination$/i.test(args[1])) args.splice(1,1);
    if (args.length !== 2 || args.some(a => a.startsWith('-'))) return [];
    return /^m/.test(cmd) ? args : [args[1]];
  }
  if (['>','>>'].includes(args.at(-2) ?? '') && ['>','>>'].includes(words.at(-2) ?? '')) return [args.at(-1)!];
  const output = words.indexOf('--output');
  if (output >= 1 && output < words.length - 1 && /^(?:node|python3?|ffmpeg|curl)(?:\.exe)?$/i.test(cmd)) return [args[output]];
  return [];
}

function record(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function input(item: EngineTurnItem) {
  const data = record(item.details) ? item.details : record(item.raw) ? item.raw : item;
  const args = record(data.input) ? data.input : {};
  const command = data.type === 'commandExecution' || item.type === 'commandExecution' ? data.command :
    /^(?:bash|shell|terminal|command|execute)$/i.test(String(data.toolName ?? data.tool ?? '')) ? args.command : null;
  return { command, cwd: data.cwd ?? args.cwd };
}

export class CommandTracker {
  private pending = new Map<string,Probe[]>();
  constructor(private root: string) {}
  start(item: EngineTurnItem) {
    const { command, cwd } = input(item);
    if (typeof command !== 'string' || this.pending.has(item.id) || this.pending.size >= 32) return;
    const probes: Probe[] = [];
    for (const dest of destinations(command)) {
      if (!dest || /[\x00-\x1f]/.test(dest)) continue;
      try {
        const absolute = path.resolve(this.root, typeof cwd === 'string' ? cwd : '.', dest);
        const relative = path.relative(this.root, absolute).replaceAll('\\','/');
        if (!relative || /[:<>]|(?:^|\/)(?:\.|node_modules(?:\/|$))/.test(relative) || path.isAbsolute(relative)) continue;
        const parent = path.dirname(absolute);
        if (key(fs.realpathSync(parent)) !== key(parent)) continue;
        const before = stamp(absolute);
        if (before === undefined) continue;
        const group = active.get(key(absolute)) ?? new Set<Probe>();
        for (const other of group) other.conflict = true;
        const probe = { absolute, relative, before, conflict: group.size > 0 };
        group.add(probe); active.set(key(absolute), group); probes.push(probe);
      } catch { /* inaccessible or missing directory: rely on native reports */ }
    }
    if (probes.length) this.pending.set(item.id, probes);
  }
  finish(item: EngineTurnItem): ChangedFile[] {
    const probes = this.pending.get(item.id) ?? [];
    this.pending.delete(item.id);
    const changes: ChangedFile[] = [];
    for (const probe of probes) {
      const { absolute, relative, before } = probe;
      const group = active.get(key(absolute));
      group?.delete(probe);
      if (!group?.size) active.delete(key(absolute));
      const data = record(item.details) ? item.details : record(item.raw) ? item.raw : item;
      if (item.type === 'dynamicToolCall' && data.success !== true) continue;
      if (probe.conflict || item.status !== 'completed' || data.success === false || (data.exitCode ?? 0) !== 0) continue;
      try {
        if (key(fs.realpathSync(path.dirname(absolute))) !== key(path.dirname(absolute))) continue;
        const after = stamp(absolute);
        if (after === undefined || before === after) continue;
        changes.push({ path: relative, changeType: before === null ? 'added' : after === null ? 'deleted' : 'modified' });
      } catch { /* no longer verifiable */ }
    }
    return changes;
  }
  clear() {
    for (const id of this.pending.keys()) this.finish({ id, type: 'commandExecution', status: 'cancelled' });
  }
}

export function connectCommandTracker(engine: EngineId, options: EngineConnectionOptions,
  connect: (opts: EngineConnectionOptions) => EngineConnection): EngineConnection {
  if (!options.cwd || !options.hostContext || options.executionScope) return connect(options);
  const tracker = new CommandTracker(options.cwd);
  const emit = createEngineEventEmitter({ engineId: engine, emit: options.onEvent });
  let turn: string | undefined;
  const stop = () => { turn = undefined; tracker.clear(); };
  const connection = connect({ ...options,
    onClosed() { stop(); options.onClosed(); },
    onEvent(event) {
      const p = event.payload;
      if (matchesLiveTurn(event, turn)) {
        if (p.type === 'turn_start' && p.turnId !== turn) {
          stop();
          turn = p.turnId;
        }
        if (turn) {
          if (p.type === 'item_start') tracker.start(p.item);
          if (p.type === 'item_complete') {
            const changes = tracker.finish(p.item);
            if (changes.length) emit({ type: 'item_complete', turnId: turn,
              item: { id: 'relay-observed-' + randomUUID(), type: 'fileChange', status: 'completed', changes } },
              { source: 'realtime', externalTurnId: turn, eventId: randomUUID() });
          }
          if (['error','turn_complete','message_complete'].includes(p.type)) stop();
        }
      }
      options.onEvent(event);
    },
  });
  return { ...connection, send(content, options) { stop(); connection.send(content, options); },
    respondToInteraction: connection.respondToInteraction.bind(connection),
    ...(connection.steer ? { steer: connection.steer.bind(connection) } : {}),
    cancel() { stop(); return connection.cancel(); }, close() { stop(); connection.close(); } };
}
