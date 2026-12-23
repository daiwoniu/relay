import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const defaultDatabase = fileURLToPath(new URL('../data/relay.db', import.meta.url));
const database = process.env.RELAY_DB_PATH ? resolve(process.env.RELAY_DB_PATH) : defaultDatabase;
const directory = dirname(database);
const username = process.argv[2];
if (process.argv.length > 3) throw new Error('用法：node server/scripts/create-edge-extension-key.mjs [Relay 管理员用户名]');
const db = new DatabaseSync(database, { readOnly: true });
let admins;
try {
  admins = db.prepare("SELECT id FROM users WHERE role='admin' AND disabled_at IS NULL AND (? IS NULL OR username=?) LIMIT 2")
    .all(username ?? null, username ?? null);
} finally { db.close(); }
if (admins.length !== 1) throw new Error('无法唯一确定配对管理员，请指定一个 Relay 管理员用户名。');
const ownerFile = resolve(directory, 'edge-extension-owner');
try {
  await writeFile(ownerFile, admins[0].id, { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  if ((await readFile(ownerFile, 'utf8')).trim() !== admins[0].id) {
    throw new Error('已配对另一个 Relay 管理员，保留现有配对。');
  }
}
try {
  await writeFile(resolve(directory, 'edge-extension-key'), randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  console.log('已生成 edge-extension-key。请在 Windows 本机打开文件并将密钥填入 Edge 扩展。');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('edge-extension-key 已存在，可继续用于配对。');
}
