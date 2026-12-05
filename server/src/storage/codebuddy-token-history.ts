import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { CODEX_HISTORY_MAX_REQUESTS, codeBuddyHistoryRequestSchema, type CodeBuddyHistoryRequest } from './codex-history-contract.js';
import { reconcileEngineStepHistory } from './engine-step-token-history.js';

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 20_000;

export function defaultCodeBuddyHistoryRoot() { return path.join(os.homedir(), '.codebuddy'); }

async function assertInRoot(root: string, filename: string) {
  const relative = path.relative(root, await fs.realpath(filename));
  if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) throw Error('CODEBUDDY_HISTORY_INVALID_PATH');
}

async function* logs(root: string, signal?: AbortSignal): AsyncIterable<string> {
  const roots = [path.join(root, 'projects'), path.join(root, 'sessions')];
  const pending = [...roots];
  let entries = 0;
  while (pending.length) {
    signal?.throwIfAborted();
    const directory = pending.pop()!;
    const stat = await fs.lstat(directory).catch(error => {
      if (roots.includes(directory) && (error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('CODEBUDDY_HISTORY_INVALID_DIRECTORY');
    await assertInRoot(root, directory);
    const handle = await fs.opendir(directory);
    for await (const item of handle) {
      if (++entries > MAX_ENTRIES) throw Error('CODEBUDDY_HISTORY_FILE_LIMIT');
      const filename = path.join(directory, item.name);
      if (item.isDirectory()) pending.push(filename);
      else if (item.isFile() && item.name.endsWith('.jsonl')) yield filename;
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function detail(values: unknown, key: string): unknown {
  if (!Array.isArray(values)) return null;
  const matches = values.flatMap(item => {
    const fields = object(item);
    return fields && Object.hasOwn(fields, key) ? [fields[key]] : [];
  });
  if (matches.length > 1 && matches.some(value => value !== matches[0])) return undefined;
  return matches.length ? matches[0] : null;
}

function conflicts<T>(left: T | null, right: T | null): boolean {
  return left !== null && right !== null && left !== right;
}

export async function readCodeBuddyTokenHistory(root: string, since: Date, until: Date, signal?: AbortSignal) {
  root = await fs.realpath(root);
  const requests = new Map<string, CodeBuddyHistoryRequest>();
  let invalid = 0, unclassified = 0, duplicate = 0, bytes = 0, lines = 0;
  for await (const filename of logs(root, signal)) {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw Error('CODEBUDDY_HISTORY_INVALID_FILE');
    if (stat.mtimeMs < since.getTime()) continue;
    await assertInRoot(root, filename);
    bytes += stat.size;
    if (stat.size > MAX_FILE_BYTES || bytes > MAX_SCAN_BYTES) throw Error('CODEBUDDY_HISTORY_BYTE_LIMIT');
    const handle = await fs.open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let contents: string;
    try {
      const opened = await handle.stat();
      if (opened.ino !== stat.ino || opened.dev !== stat.dev || opened.nlink !== 1 || opened.size < stat.size)
        throw Error('CODEBUDDY_HISTORY_INVALID_FILE');
      const buffer = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < buffer.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) throw Error('CODEBUDDY_HISTORY_INVALID_FILE');
        offset += bytesRead;
      }
      contents = buffer.toString('utf8');
    } finally { await handle.close(); }
    const records = contents.split('\n');
    for (const [index, line] of records.entries()) {
      if (++lines % 256 === 0) await setImmediate();
      signal?.throwIfAborted();
      if (!line.includes('"providerData"') || !line.includes('"usage"')) continue;
      let entry: Record<string, unknown> | undefined;
      try { entry = object(JSON.parse(line)); }
      catch { if (index !== records.length - 1) invalid++; continue; }
      if (!entry || (entry.type !== 'function_call' && !(entry.type === 'message' && entry.role === 'assistant'))) continue;
      const recorded = entry.timestamp;
      const observedAt = typeof recorded === 'number' ? recorded : typeof recorded === 'string' ? Date.parse(recorded) : NaN;
      if (!Number.isSafeInteger(observedAt)) { invalid++; continue; }
      if (observedAt < since.getTime() || observedAt >= until.getTime()) continue;
      const provider = object(entry.providerData), usage = object(provider?.usage);
      if (!usage) continue;
      if (usage.requests !== 1 || typeof provider?.conversationRequestId !== 'string' || !Number.isSafeInteger(provider.stepSeq)) {
        unclassified++;
        continue;
      }
      const model = typeof provider.model === 'string' && provider.model.length > 0 && provider.model.length <= 200 ? provider.model : null;
      const parsed = codeBuddyHistoryRequestSchema.safeParse({ engine: 'codebuddy', sessionId: entry.sessionId,
        turnId: provider.conversationRequestId, step: provider.stepSeq, observedAt, model,
        input: usage.inputTokens, output: usage.outputTokens, total: usage.totalTokens,
        cacheRead: detail(usage.inputTokensDetails, 'cached_tokens'), reasoning: detail(usage.outputTokensDetails, 'reasoning_tokens') });
      if (!parsed.success) { invalid++; continue; }
      const item = parsed.data;
      if (item.total !== item.input + item.output || (item.cacheRead ?? 0) > item.input || (item.reasoning ?? 0) > item.output) {
        invalid++;
        continue;
      }
      if (item.total === 0) continue;
      const key = JSON.stringify([item.sessionId, item.turnId, item.step]);
      const prior = requests.get(key);
      if (prior) {
        if (prior.input !== item.input || prior.output !== item.output || conflicts(prior.cacheRead, item.cacheRead)
          || conflicts(prior.reasoning, item.reasoning) || conflicts(prior.model, item.model)) throw Error('CODEBUDDY_HISTORY_CONFLICTING_REQUEST');
        requests.set(key, { ...prior, model: prior.model ?? item.model,
          cacheRead: prior.cacheRead ?? item.cacheRead, reasoning: prior.reasoning ?? item.reasoning,
          observedAt: Math.min(prior.observedAt, item.observedAt) });
        duplicate++;
        continue;
      }
      if (requests.size >= CODEX_HISTORY_MAX_REQUESTS) throw Error('CODEBUDDY_HISTORY_REQUEST_LIMIT');
      requests.set(key, item);
    }
  }
  return { requests: [...requests.values()], invalid, unclassified, duplicate };
}

export function reconcileCodeBuddyTokenHistory(db: DatabaseSync, requests: Iterable<CodeBuddyHistoryRequest>, apply = false) {
  function* normalized() {
    for (const item of requests) {
      if (item.total !== item.input + item.output) throw Error('ENGINE_HISTORY_INVALID_AMOUNTS');
      yield { ...item, stepId: JSON.stringify([item.turnId, item.step]), provider: null, cacheWrite: null };
    }
  }
  return reconcileEngineStepHistory(db, 'codebuddy', normalized(), apply);
}
