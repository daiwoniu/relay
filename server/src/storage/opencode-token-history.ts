import { reconcileEngineStepHistory } from './engine-step-token-history.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { openCodeHistoryRequestSchema, normalizeOpenCodeStep, CODEX_HISTORY_MAX_REQUESTS, MAX_OPENCODE_TURN_STEPS, type OpenCodeHistoryRequest } from './codex-history-contract.js';

export function defaultOpenCodeHistoryDatabase() {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'opencode.db');
}

async function sidecarExists(filename: string) {
  return fs.lstat(filename).then(() => true, error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  });
}

function optionalLabel(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

const stepFields = `p.id, p.session_id, p.time_created,
  json_extract(m.data,'$.parentID') AS parent_id, json_extract(m.data,'$.modelID') AS model,
  json_extract(m.data,'$.providerID') AS provider, json_extract(p.data,'$.tokens.input') AS input,
  json_extract(p.data,'$.tokens.output') AS output, json_extract(p.data,'$.tokens.reasoning') AS reasoning,
  json_extract(p.data,'$.tokens.cache.read') AS cache_read, json_extract(p.data,'$.tokens.cache.write') AS cache_write,
  json_extract(p.data,'$.tokens.total') AS total`;

function parseStep(row: Record<string, SQLOutputValue>) {
  const parsed = openCodeHistoryRequestSchema.safeParse({
    engine: 'opencode', sessionId: row.session_id, stepId: row.id, turnId: row.parent_id, observedAt: row.time_created,
    model: optionalLabel(row.model, 200), provider: optionalLabel(row.provider, 120),
    input: row.input, output: row.output, reasoning: row.reasoning, cacheRead: row.cache_read, cacheWrite: row.cache_write,
  });
  if (!parsed.success) return null;
  const { total } = normalizeOpenCodeStep(parsed.data);
  return Number.isSafeInteger(total) && (row.total === null || row.total === total) ? parsed.data : null;
}

type PromptCursor = { createdAt: number; id: string };

export function captureOpenCodePromptCursor(filename: string, sessionId: string): PromptCursor {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const row = db.prepare(`SELECT id,time_created FROM message WHERE session_id=?
      ORDER BY time_created DESC,id DESC LIMIT 1`).get(sessionId);
    return row ? { createdAt: Number(row.time_created), id: String(row.id) } : { createdAt: 0, id: '' };
  } finally { db.close(); }
}

export function readOpenCodePromptSteps(filename: string, sessionId: string, cursor: PromptCursor, sentText: string) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('BEGIN');
    const users = db.prepare(`SELECT id FROM message WHERE session_id=? AND (time_created,id)>(?,?)
      AND json_extract(data,'$.role')='user' LIMIT 2`).all(sessionId, cursor.createdAt, cursor.id);
    if (users.length !== 1) return [];
    const parentId = users[0]!.id!;
    const text = db.prepare(`SELECT json_extract(data,'$.text') AS text FROM part WHERE session_id=? AND message_id=?
      AND json_extract(data,'$.type')='text' AND coalesce(json_extract(data,'$.synthetic'),0)=0
      ORDER BY id LIMIT 2`).all(sessionId, parentId);
    if (text.length !== 1 || text[0]!.text !== sentText) return [];
    const rows = db.prepare(`SELECT ${stepFields}
      FROM message m JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id
      WHERE m.session_id=? AND (m.time_created,m.id)>(?,?) AND json_extract(m.data,'$.role')='assistant'
        AND json_extract(m.data,'$.parentID')=? AND json_extract(p.data,'$.type')='step-finish'
      ORDER BY p.time_created,p.id LIMIT ?`).all(sessionId, cursor.createdAt, cursor.id, parentId, MAX_OPENCODE_TURN_STEPS + 1);
    if (rows.length > MAX_OPENCODE_TURN_STEPS) return [];
    const steps: OpenCodeHistoryRequest[] = [];
    for (const row of rows) {
      const step = parseStep(row);
      if (!step) return [];
      if (normalizeOpenCodeStep(step).total > 0) steps.push(step);
    }
    return steps;
  } finally { db.close(); }
}

async function scan(db: DatabaseSync, since: Date, until: Date, signal?: AbortSignal) {
  const requests: OpenCodeHistoryRequest[] = [];
  let invalid = 0, unclassified = 0, duplicate = 0, checked = 0;
  const steps = db.prepare(`SELECT ${stepFields}, s.time_created AS session_created, m.id AS assistant_id,
       json_extract(m.data,'$.time.created') AS assistant_created
    FROM part p JOIN session s ON s.id=p.session_id
    LEFT JOIN message m ON m.id=p.message_id AND m.session_id=p.session_id AND json_extract(m.data,'$.role')='assistant'
    WHERE p.time_created>=? AND p.time_created<? AND json_extract(p.data,'$.type')='step-finish'
    ORDER BY p.time_created, p.id LIMIT ?`);
  for (const row of steps.iterate(since.getTime(), until.getTime(), CODEX_HISTORY_MAX_REQUESTS + 1)) {
    if (++checked > CODEX_HISTORY_MAX_REQUESTS) throw Error('OPENCODE_HISTORY_REQUEST_LIMIT');
    if (checked % 256 === 0) await setImmediate();
    signal?.throwIfAborted();
    if (!row.assistant_id || !row.parent_id || typeof row.assistant_created !== 'number') { unclassified++; continue; }
    // Forks can regenerate part IDs and creation times, but preserve the assistant's original timestamp.
    if (Number(row.time_created) < Number(row.session_created) || row.assistant_created < Number(row.session_created)) { duplicate++; continue; }
    const step = parseStep(row);
    if (!step) { invalid++; continue; }
    if (normalizeOpenCodeStep(step).total > 0) requests.push(step);
  }
  return { requests, invalid, unclassified, duplicate };
}

export async function readOpenCodeTokenHistory(filename: string, since: Date, until: Date, signal?: AbortSignal) {
  const stat = await fs.lstat(filename, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw Error('OPENCODE_HISTORY_INVALID_DATABASE');
  let normal: DatabaseSync | undefined;
  try {
    normal = new DatabaseSync(filename, { readOnly: true });
    normal.exec('BEGIN');
    normal.prepare("SELECT 1 FROM sqlite_master WHERE name='part'").get();
    return await scan(normal, since, until, signal);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('unable to open database file')) throw error;
  } finally { normal?.close(); }

  // An inactive WAL-format database can need a shared-memory file even on read-only open.
  // Immutable mode is safe here only if the main file stays unchanged and no journal exists.
  const hasJournal = async () => await sidecarExists(`${filename}-wal`) || await sidecarExists(`${filename}-journal`);
  if (await hasJournal()) throw Error('OPENCODE_HISTORY_SNAPSHOT_UNAVAILABLE');
  const snapshot = new DatabaseSync(`${pathToFileURL(filename).href}?immutable=1`, { readOnly: true });
  try {
    const result = await scan(snapshot, since, until, signal);
    const after = await fs.lstat(filename, { bigint: true });
    if (await hasJournal() || stat.ino !== after.ino || stat.dev !== after.dev || stat.mtimeNs !== after.mtimeNs || stat.size !== after.size) {
      throw Error('OPENCODE_HISTORY_SNAPSHOT_CHANGED');
    }
    return result;
  } finally { snapshot.close(); }
}

export function reconcileOpenCodeTokenHistory(db: DatabaseSync, requests: Iterable<OpenCodeHistoryRequest>, apply = false) {
  function* normalized() {
    for (const item of requests) yield normalizeOpenCodeStep(item);
  }
  return reconcileEngineStepHistory(db, 'opencode', normalized(), apply);
}
