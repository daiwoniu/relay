import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { hashSessionToken } from '../auth/session.js';
import { createAnalyticsRouter } from '../analytics/routes.js';
import { AnalyticsService } from '../analytics/service.js';
import { readAiUsage } from './native-ai-usage.js';
import { TOKEN_CONSUMPTION_SCHEMA_SQL } from './native-token-consumption.js';
import { fixture } from './storage-fixture.test-support.js';
import { StorageWorkerClient } from './worker-client.js';

test('用量聚合按北京时间分日，区分未知、零与部分覆盖的缓存记录', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT, deleted_at INTEGER);
      INSERT INTO projects VALUES ('live','活跃项目',NULL),('deleted','已删除',42); ${TOKEN_CONSUMPTION_SCHEMA_SQL}`);
    const insert = db.prepare(`INSERT INTO ai_token_consumption
      (engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,model,input_tokens,output_tokens,total_tokens,cached_input_tokens)
      VALUES ('codex','thread','turn','codex_request',?,'s','a',?,?,' model ',100,10,110,?)`);
    const midnight = Date.parse('2026-12-04T16:00:00Z');
    insert.run(1, 'live', midnight - 1, 80);
    insert.run(2, 'live', midnight, null);
    insert.run(3, 'live', midnight + 1, 0);
    insert.run(4, 'live', midnight + 2, 170);
    insert.run(5, 'deleted', midnight, 40);
    insert.run(6, 'missing', midnight, 40);
    insert.run(7, 'live', midnight + 90_000, 40);
    insert.run(8, 'live', midnight - 7 * 86_400_000, 40);
    const report = readAiUsage(db, 7, midnight + 30_000);
    assert.equal(report.days[0], '2026-11-29');
    assert.equal(report.days.at(-1), '2026-12-05');
    assert.deepEqual(report.rows.map(({ day, model, total, cacheRead, cacheCoveredInput }) => ({ day, model, total, cacheRead, cacheCoveredInput })), [
      { day: '2026-12-04', model: 'model', total: 110, cacheRead: 80, cacheCoveredInput: 100 },
      { day: '2026-12-05', model: 'model', total: 330, cacheRead: 0, cacheCoveredInput: 100 },
    ]);
  } finally {
    db.close();
  }
});

test('AI 用量 HTTP 入口与存储 Worker 都检查实时管理员权限', async () => {
  const f = fixture();
  f.mutate(`${TOKEN_CONSUMPTION_SCHEMA_SQL}
    INSERT INTO auth_sessions (token_hash,user_id,expires_at) VALUES
      ('${hashSessionToken('usage-admin')}','admin',${Date.now() + 3_600_000}),
      ('${hashSessionToken('usage-member')}','owner',${Date.now() + 3_600_000});
    INSERT INTO ai_token_consumption
      (engine,engine_session_id,engine_turn_id,source,counter,session_id,attempt_id,project_id,observed_at,input_tokens,output_tokens,total_tokens)
      VALUES ('codex','t','turn','codex_request',1,'session','a','project',${Date.now()},120,15,135);`);
  const port = await StorageWorkerClient.open({ filename: f.filename, storeId: 'usage-test', generation: 1, initialize: true });
  try {
    const app = createAnalyticsRouter({ port, service: new AnalyticsService(port) });
    const path = '/api/admin/ai-usage';
    const headers = { cookie: 'relay_session=usage-admin' };
    assert.equal((await app.request(path)).status, 401);
    assert.equal((await app.request(path, { headers: { cookie: 'relay_session=usage-member' } })).status, 403);
    assert.equal((await app.request(`${path}?days=8`, { headers })).status, 400);
    await assert.rejects(port.readAiUsage({ principal: { kind: 'user', userId: 'owner', authSessionHash: 'auth-owner' }, days: 7 }), { code: 'FORBIDDEN' });
    const response = await app.request(`${path}?days=7`, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const report = await response.json();
    assert.equal(report.days.length, 7);
    assert.equal(report.rows[0].total, 135);
    assert.equal(report.rows[0].model, null);
    assert.equal(report.rows[0].cacheCoveredInput, 0);
    assert.equal('engine_session_id' in report.rows[0], false);
    f.mutate("UPDATE users SET role='member' WHERE id='admin'");
    assert.equal((await app.request(path, { headers })).status, 403);
  } finally {
    await port.close();
    f.cleanup();
  }
});
