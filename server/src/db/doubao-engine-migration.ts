import type { SQLiteDB } from './index.js';

type Database = Pick<SQLiteDB, 'all' | 'get' | 'exec'>;
const engineCheck = /\b(engine|engine_id|default_engine)\s+IN\s*\(\s*'codex'\s*,\s*'codebuddy'\s*,\s*'opencode'\s*,\s*'zcode'\s*\)/gi;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const engineTables = new Set([
  'sessions', 'users', 'engine_turn_facts', 'engine_terminal_decisions',
  'engine_concurrency_settings', 'engine_queue_entries', 'engine_resource_leases',
]);

function tablesToWiden(db: Database) {
  return db.all("SELECT name, sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL ORDER BY name")
    .flatMap(row => {
      if (!engineTables.has(String(row.name))) return [];
      const sql = String(row.sql);
      const widened = sql.replace(engineCheck, "$1 IN ('codex','codebuddy','opencode','zcode','doubao')");
      return sql === widened ? [] : [{ name: String(row.name), widened }];
    });
}

export function needsDoubaoEngineSupport(db: Database): boolean {
  return tablesToWiden(db).length > 0;
}

/** The caller owns the transaction, backup and foreign-key checks. */
export function widenDoubaoEngineChecks(db: Database): void {
  for (const { name, widened } of tablesToWiden(db)) {
    const table = quote(name);
    const previous = quote(`${name}_pre_doubao`);
    const columns = db.all(`PRAGMA table_xinfo(${table})`)
      .filter(column => Number(column.hidden) === 0)
      .map(column => quote(String(column.name))).join(', ');
    const schema = db.all("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY type, name", [name]);
    db.exec(`ALTER TABLE ${table} RENAME TO ${previous}`);
    db.exec(widened);
    db.exec(`INSERT INTO ${table} (${columns}) SELECT ${columns} FROM ${previous}`);
    db.exec(`DROP TABLE ${previous}`);
    for (const item of schema) db.exec(String(item.sql));
  }
}
