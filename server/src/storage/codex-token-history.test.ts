import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readCodexTokenHistory, reconcileCodexTokenHistory } from './codex-token-history.js';
import { TOKEN_CONSUMPTION_SCHEMA_SQL } from './native-token-consumption.js';
import { StoreOwner } from './store-owner.js';

test('Codex rollout imports the remaining requests once, keeping existing live use and excluding copied history', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-token-rollout-'));
  const db = new DatabaseSync(':memory:');
  const start = Date.parse('2026-11-05T00:00:00Z');
  const entry = (type: string, payload: object, offset: number) => ({ type, payload, timestamp: new Date(start + offset).toISOString() });
  const request = (offset: number, total: number) => entry('event_msg', { type: 'token_count', info: {
    total_token_usage: { total_tokens: total },
    last_token_usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 80 },
  } }, offset);
  const trace = (id: string, turn: string, offset: number) => [
    entry('session_meta', { id, originator: 'relay', model_provider: 'openai' }, 0),
    entry('event_msg', { type: 'task_started', turn_id: turn }, offset),
    entry('turn_context', { turn_id: turn, model: 'confirmed', effort: 'high' }, offset),
    request(offset + 1, 120), request(offset + 2, 240),
  ];
  try {
    await fs.mkdir(path.join(root, 'sessions'));
    for (const [name, events] of [['original', trace('parent', 'turn', 10)], ['duplicate', trace('parent', 'turn', 10)],
      ['fork', [...trace('child', 'turn', 10), entry('event_msg', { type: 'task_started', turn_id: 'child-turn' }, 30), request(31, 360)]],
      ['unbound', trace('unbound', 'turn', 10)]] as const) {
      await fs.writeFile(path.join(root, 'sessions', `${name}.jsonl`), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    }
    db.exec(`CREATE TABLE sessions(id TEXT, project_id TEXT, owner_user_id TEXT, created_at INTEGER, engine TEXT, engine_session_id TEXT, codex_thread_id TEXT);
      CREATE TABLE engine_terminal_decisions(session_id TEXT, engine TEXT, external_turn_id TEXT, attempt_id TEXT);`);
    db.exec(TOKEN_CONSUMPTION_SCHEMA_SQL);
    const bind = db.prepare("INSERT INTO sessions VALUES (?, 'project', 'owner', ?, 'codex', ?, NULL)");
    bind.run('parent-session', start, 'parent');
    bind.run('child-session', start + 25, 'child');
    db.exec(`INSERT INTO ai_token_consumption(engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,input_tokens,output_tokens,total_tokens)
      VALUES('codex','parent','turn','codex_request',120,'parent-session','live','project',${start + 11},100,20,120)`);

    const scan = await readCodexTokenHistory(root, new Date(start), new Date(start + 60));
    assert.equal(scan.duplicate, 2);
    assert.equal(scan.requests.length, 7);
    const preview = reconcileCodexTokenHistory(db, scan.requests);
    assert.deepEqual(preview, { insertable: 2, tokens: 240, alreadyRecorded: 1, conflicting: 0, noUniqueSession: 2, beforeSessionCreation: 2 });
    assert.equal(db.prepare('SELECT count(*) AS n FROM ai_token_consumption').get()?.n, 1);

    db.exec('BEGIN');
    assert.deepEqual(reconcileCodexTokenHistory(db, scan.requests, true), preview);
    db.exec('COMMIT');
    assert.equal(db.prepare("SELECT model FROM ai_token_consumption WHERE engine_session_id='parent' AND ingest_origin='codex_rollout'").get()?.model, 'confirmed');
    assert.equal(db.prepare("SELECT model FROM ai_token_consumption WHERE engine_session_id='child'").get()?.model, null);
    assert.equal(reconcileCodexTokenHistory(db, scan.requests).alreadyRecorded, 3);

    db.exec("UPDATE ai_token_consumption SET input_tokens=101 WHERE ingest_origin='live'");
    db.exec('BEGIN');
    assert.throws(() => reconcileCodexTokenHistory(db, scan.requests, true), /CONFLICTING_LEDGER/);
    db.exec('ROLLBACK');
  } finally {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('history command applies offline with a backup and a repeat is idempotent', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-token-offline-'));
  try {
    const filename = path.join(root, 'synthetic.db');
    const db = new DatabaseSync(filename);
    db.exec(`CREATE TABLE sessions(id TEXT, project_id TEXT, owner_user_id TEXT, created_at INTEGER, engine TEXT, engine_session_id TEXT, codex_thread_id TEXT);
      INSERT INTO sessions VALUES('relay-session','project','owner',1,'codex','thread',NULL);
      CREATE TABLE engine_terminal_decisions(session_id TEXT, engine TEXT, external_turn_id TEXT, attempt_id TEXT);`);
    db.exec(TOKEN_CONSUMPTION_SCHEMA_SQL);
    db.exec('ALTER TABLE ai_token_consumption DROP COLUMN ingest_origin');
    db.close();
    const data = [
      { type: 'session_meta', payload: { id: 'thread', originator: 'relay', model_provider: 'openai' } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
      { type: 'event_msg', payload: { type: 'token_count', info: null } },
      { type: 'event_msg', payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 }, total_token_usage: { total_tokens: 12 },
      } } },
    ];
    await fs.mkdir(path.join(root, 'sessions'));
    const logfile = path.join(root, 'sessions', 'run.jsonl');
    const lines = data.map(row => JSON.stringify({ ...row, timestamp: '2026-11-05T08:00:00Z' })).join('\n');
    await fs.writeFile(logfile, lines);
    const script = fileURLToPath(new URL('../../scripts/codex-token-history.ts', import.meta.url));
    const run = async () => JSON.parse((await promisify(execFile)(process.execPath, ['--import', 'tsx', script,
      '--since', '2026-11-05', '--until', '2026-11-06', '--db', filename, '--codex-root', root, '--apply'], { timeout: 20_000 })).stdout);
    await fs.writeFile(logfile, `${lines}\n{"type":"event_msg","payload":{"type":"token_count"`);
    const active = await StoreOwner.acquire(filename);
    try { await assert.rejects(run(), /CODEX_HISTORY_DATABASE_BUSY/); }
    finally { await active.release(); }
    await assert.rejects(run(), /CODEX_HISTORY_INVALID_LOG_ENTRIES: 1/);
    assert.deepEqual((await fs.readdir(root)).filter(name => name.endsWith('.bak')), []);
    await fs.writeFile(logfile, lines);
    const first = await run();
    assert.equal(first.insertable, 1);
    assert.equal(first.invalidLogEntries, 0);
    const imported = new DatabaseSync(filename, { readOnly: true });
    try { assert.equal(imported.prepare('SELECT ingest_origin FROM ai_token_consumption').get()?.ingest_origin, 'codex_rollout'); }
    finally { imported.close(); }
    const saved = new DatabaseSync(first.backup, { readOnly: true });
    try { assert.equal(saved.prepare('SELECT count(*) AS n FROM ai_token_consumption').get()?.n, 0); }
    finally { saved.close(); }
    const second = await run();
    assert.equal(second.insertable, 0);
    assert.equal(second.alreadyRecorded, 1);
    assert.equal(second.backup, undefined);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
