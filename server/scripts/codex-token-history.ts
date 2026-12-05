import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readCodexTokenHistory, reconcileCodexTokenHistory } from '../src/storage/codex-token-history.js';
import { TOKEN_CONSUMPTION_ORIGIN_SQL } from '../src/storage/native-token-consumption.js';
import { StoreOwner } from '../src/storage/store-owner.js';
import { StorageContractError } from '../src/storage/command-boundary.js';
import { queueOnlineTokenHistory } from '../src/system/online-codex-token-history.js';
import { tokenHistoryEngineSchema } from '../src/storage/codex-history-contract.js';
import { defaultOpenCodeHistoryDatabase, readOpenCodeTokenHistory, reconcileOpenCodeTokenHistory } from '../src/storage/opencode-token-history.js';
import { defaultCodeBuddyHistoryRoot, readCodeBuddyTokenHistory, reconcileCodeBuddyTokenHistory } from '../src/storage/codebuddy-token-history.js';

const localDay = (value: string | undefined) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw Error('Use YYYY-MM-DD for --since and --until.');
  const utc = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== value) throw Error(`Invalid date ${value}`);
  return new Date(utc.getTime() - 8 * 3600_000);
};

async function main() {
  const { values } = parseArgs({ options: {
    since: { type: 'string' }, until: { type: 'string' }, db: { type: 'string' },
    engine: { type: 'string' }, 'opencode-db': { type: 'string' }, 'codebuddy-root': { type: 'string' },
    'codex-root': { type: 'string' }, apply: { type: 'boolean' }, queue: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('npm --prefix server run token-history -- --since YYYY-MM-DD --until YYYY-MM-DD [--engine codex|opencode|codebuddy] [--db PATH] [--queue | --apply]');
    console.log('Asia/Shanghai dates. The end date is exclusive. Maximum interval: 31 days. Default: read-only preview.');
    console.log('--apply requires exclusive ownership of an initialized database, and creates a verified backup.');
    console.log('--queue uses the backend engine source. --codex-root, --opencode-db and --codebuddy-root can override preview sources.');
    return;
  }
  const since = localDay(values.since), until = localDay(values.until);
  const span = until.getTime() - since.getTime();
  if (span <= 0 || span > 31 * 86400_000) throw Error('Choose an interval of 1 to 31 days.');
  const engine = tokenHistoryEngineSchema.parse(values.engine ?? 'codex');
  if (engine !== 'codex' && values.apply) throw Error('Use --queue to write OpenCode or CodeBuddy history.');
  const overrides = { codex: values['codex-root'], opencode: values['opencode-db'], codebuddy: values['codebuddy-root'] };
  if (Object.entries(overrides).some(([name, value]) => value && name !== engine)) throw Error('The source override must match --engine.');
  const database = path.resolve(values.db ?? process.env.RELAY_DB_PATH ?? fileURLToPath(new URL('../data/relay.db', import.meta.url)));
  if (values.queue) {
    if (values.apply || overrides[engine]) throw Error('--queue does not accept --apply or a source override.');
    const db = new DatabaseSync(database, { readOnly: true });
    let storeId: string;
    try {
      const value = db.prepare('SELECT store_id FROM _relay_storage_meta WHERE singleton=1').get()?.store_id;
      if (typeof value !== 'string' || !value) throw Error('CODEX_HISTORY_INVALID_STORE');
      storeId = value;
    } finally { db.close(); }
    const queued = await queueOnlineTokenHistory(database, storeId, since, until, engine);
    console.log(JSON.stringify({ mode: 'queued', engine, ...queued }, null, 2));
    return;
  }
  const root = path.resolve(values['codex-root'] ?? path.join(homedir(), '.codex'));
  const counts = (scan: { requests: unknown[]; invalid: number; duplicate: number; unclassified: number }) => ({
    scannedRequests: scan.requests.length, duplicateLogEntries: scan.duplicate,
    unresolvedLogEntries: scan.unclassified, invalidLogEntries: scan.invalid,
  });
  if (!values.apply) {
    const reconcile = async () => {
      if (engine === 'opencode') {
        const scan = await readOpenCodeTokenHistory(path.resolve(values['opencode-db'] ?? defaultOpenCodeHistoryDatabase()), since, until);
        return { counts: counts(scan), read: (db: DatabaseSync) => reconcileOpenCodeTokenHistory(db, scan.requests) };
      }
      if (engine === 'codebuddy') {
        const scan = await readCodeBuddyTokenHistory(path.resolve(overrides.codebuddy ?? defaultCodeBuddyHistoryRoot()), since, until);
        return { counts: counts(scan), read: (db: DatabaseSync) => reconcileCodeBuddyTokenHistory(db, scan.requests) };
      }
      const scan = await readCodexTokenHistory(root, since, until);
      return { counts: counts(scan), read: (db: DatabaseSync) => reconcileCodexTokenHistory(db, scan.requests) };
    };
    const preview = await reconcile();
    const db = new DatabaseSync(database, { readOnly: true });
    try {
      db.exec('BEGIN');
      const summary = preview.read(db);
      db.exec('COMMIT');
      console.log(JSON.stringify({ mode: 'preview', engine, ...preview.counts, ...summary }, null, 2));
    } finally { db.close(); }
    return;
  }

  // The server and the maintenance command use the same owner fence.
  const owner = await StoreOwner.acquire(database).catch(error => {
    if (error instanceof StorageContractError && error.code === 'CONFLICT') throw Error('CODEX_HISTORY_DATABASE_BUSY');
    throw error;
  });
  try {
    const scan = await readCodexTokenHistory(root, since, until);
    if (scan.invalid) throw Error(`CODEX_HISTORY_INVALID_LOG_ENTRIES: ${scan.invalid}`);
    await owner.assertCurrent();
    const db = new DatabaseSync(owner.filename);
    try {
      const summary = reconcileCodexTokenHistory(db, scan.requests);
      if (summary.conflicting) throw Error('CODEX_HISTORY_CONFLICTING_LEDGER');
      if (!summary.insertable) {
        console.log(JSON.stringify({ mode: 'apply', ...counts(scan), ...summary }, null, 2));
        return;
      }
      const snapshotPath = `${owner.filename}.pre-token-history-${randomUUID()}.bak`;
      await backup(db, snapshotPath);
      const saved = new DatabaseSync(snapshotPath, { readOnly: true });
      try {
        if (saved.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('CODEX_HISTORY_BACKUP_INVALID');
      } finally { saved.close(); }

      await owner.assertCurrent();
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!db.prepare('PRAGMA table_info(ai_token_consumption)').all().some(row => row.name === 'ingest_origin')) db.exec(TOKEN_CONSUMPTION_ORIGIN_SQL);
        const applied = reconcileCodexTokenHistory(db, scan.requests, true);
        db.exec('COMMIT');
        console.log(JSON.stringify({ mode: 'apply', ...counts(scan), ...applied, backup: snapshotPath }, null, 2));
      } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
    } finally { db.close(); }
  } finally { await owner.release(); }
}

await main().catch(error => { console.error(error instanceof Error ? error.message : 'CODEX_HISTORY_FAILED'); process.exitCode = 1; });
