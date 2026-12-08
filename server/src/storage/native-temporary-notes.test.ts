import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Hono } from 'hono';
import { hashSessionToken } from '../auth/session.js';
import { createStoredAuthModule } from '../routes/stored-auth.js';
import { fixture } from './storage-fixture.test-support.js';
import type { TemporaryNote } from '../contracts/temporary-notes.js';
import { TEMPORARY_NOTES_SCHEMA_SQL, type TemporaryNoteChange } from './temporary-notes-contract.js';
import { StorageWorkerClient } from './worker-client.js';

test('temporary notes share committed changes between devices, isolate accounts and survive a restart', async () => {
  const f = fixture();
  f.mutate(TEMPORARY_NOTES_SCHEMA_SQL);
  for (const [device, user] of [['desktop', 'owner'], ['phone', 'owner'], ['other', 'other'], ['admin', 'admin']]) {
    f.mutate(`INSERT INTO auth_sessions(token_hash,user_id,expires_at)
      VALUES('${hashSessionToken(device)}','${user}',${Date.now() + 600000})`);
  }
  const storage = { filename: f.filename, storeId: 'notes-test', generation: 1 };
  let port = await StorageWorkerClient.open({ ...storage, initialize: true });
  const app = () => new Hono().route('/api/auth', createStoredAuthModule({
    port, storeId: storage.storeId, generation: 1, workspacePath: 'D:/synthetic', recheckUserAccess: () => {},
  }).router);
  const endpoint = '/api/auth/temporary-notes';
  const remote = (device: string, user = 'owner') => ({
    cookie: `relay_session=${device}`, 'x-relay-notes-account': user,
  });
  const read = (device: string, user?: string) => app().request(endpoint, { headers: remote(device, user) });
  const write = (device: string, changes: TemporaryNoteChange[], operation = randomUUID(), user?: string) => app().request(endpoint, {
    method: 'PATCH',
    headers: { ...remote(device, user), 'content-type': 'application/json', 'x-relay-operation-id': operation },
    body: JSON.stringify({ changes }),
  });
  const writeWithoutCustomHeaders = (changes: TemporaryNoteChange[], operationId: string = randomUUID(), accountId = 'owner') => app().request(endpoint, {
    method: 'PATCH',
    headers: { cookie: 'relay_session=desktop', 'content-type': 'application/json' },
    body: JSON.stringify({ accountId, operationId, changes }),
  });
  const makeNote = (id: string, content = id) => ({ id, content, createdAt: 1, updatedAt: 1 });
  const save = (id: string, content?: string): TemporaryNoteChange => ({ kind: 'save', note: makeNote(id, content) });
  const notes = async (device: string, user?: string): Promise<TemporaryNote[]> => {
    const response = await read(device, user);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    return (await response.json()).notes;
  };
  try {
    assert.equal((await app().request(endpoint)).status, 401);
    assert.equal((await read('other')).status, 403);
    assert.equal((await write('other', [save('spoof')])).status, 403);
    const headerFree = await app().request(endpoint, { headers: { cookie: 'relay_session=phone' } });
    assert.equal(headerFree.status, 200);
    assert.deepEqual(await headerFree.json(), { accountId: 'owner', notes: [] });
    assert.equal((await writeWithoutCustomHeaders([save('spoof')], randomUUID(), 'other')).status, 403);
    assert.equal((await writeWithoutCustomHeaders([save('missing-key')], '')).status, 400);
    const operation = randomUUID();
    const results = await Promise.all([
      writeWithoutCustomHeaders([save('a')], operation),
      write('phone', [save('b')]),
    ]);
    assert.deepEqual(results.map((response) => response.status), [200, 200]);
    assert.deepEqual((await notes('desktop')).map(({ id }) => id), ['a', 'b']);
    assert.deepEqual(await notes('other', 'other'), []);
    assert.deepEqual(await notes('admin', 'admin'), []);
    assert.equal((await write('phone', [save('a', 'updated')])).status, 200);
    const importLegacy: TemporaryNoteChange = { kind: 'import', note: makeNote('a', 'legacy') };
    assert.equal((await write('desktop', [importLegacy])).status, 200);
    assert.equal((await write('desktop', [importLegacy])).status, 200);
    const imported = await notes('phone');
    assert.equal(imported.find(({ id }) => id === 'a')?.content, 'updated');
    const legacyCopy = imported.filter(({ content }) => content === 'legacy');
    assert.equal(legacyCopy.length, 1);
    assert.equal((await write('phone', [{ kind: 'delete', id: 'a' }, { kind: 'delete', id: legacyCopy[0].id }])).status, 200);
    assert.equal((await writeWithoutCustomHeaders([save('a')], operation)).status, 200);
    assert.deepEqual((await notes('phone')).map(({ id }) => id), ['b']);

    const fill = await write('desktop', Array.from({ length: 10 }, (_, index) => save(`fill-${index}`)));
    assert.equal(fill.status, 200);
    assert.deepEqual((await fill.json()).rejectedIds, ['fill-9']);
    assert.equal((await write('phone', [{ kind: 'delete', id: 'b' }, save('a', 'restored')])).status, 200);
    assert.equal((await write('desktop', [save('oversized', 'x'.repeat(501))])).status, 400);
    const escapedBatch = Array.from({ length: 10 }, (_, index) => save(
      String(index) + '\u0001'.repeat(127), 'x' + '\u0001'.repeat(499),
    ));
    assert.ok(Buffer.byteLength(JSON.stringify({ changes: escapedBatch })) > 32 * 1024);
    const escapedResult = await write('other', escapedBatch, randomUUID(), 'other');
    assert.equal(escapedResult.status, 200);
    assert.deepEqual((await escapedResult.json()).rejectedIds, []);

    await port.close();
    port = await StorageWorkerClient.open(storage);
    const afterRestart = await notes('phone');
    assert.equal(afterRestart.length, 10);
    assert.equal(afterRestart.find(({ id }) => id === 'a')?.content, 'restored');
  } finally {
    await port.close();
    f.cleanup();
  }
});
