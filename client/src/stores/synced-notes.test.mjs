import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTsxForTest } from '../components/ui/tsx-test-helper.mjs';
import { LOCAL_NOTES_STORAGE_KEY } from './local-notes.ts';

const { getNotesSync } = await loadTsxForTest(new URL('./synced-notes.ts', import.meta.url).href, new Map([
  [new URL('../api/client.ts', import.meta.url).href, `
    export class ApiError extends Error {}
    export const jsonBody = (input) => ({ body: JSON.stringify(input) });
    export const requestJson = (...args) => globalThis.requestNotesForTest(...args);
  `],
]));

function installSessionStorage(stored = new Map()) {
  const storage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  };
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  return storage;
}

test('an uncertain save retries its exact request without discarding a newer edit', async () => {
  const storage = installSessionStorage();
  let notes = [];
  const requests = [];
  globalThis.requestNotesForTest = async (_url, { method, headers, body }) => {
    if (method === 'PATCH') {
      requests.push({ operationId: headers['x-relay-operation-id'], body });
      const { accountId, operationId, changes } = JSON.parse(body);
      assert.equal(accountId, 'account-a');
      assert.equal(operationId, headers['x-relay-operation-id']);
      notes = [changes[0].note];
      if (requests.length === 1) throw new Error('response lost after commit');
      if (requests.length === 2) return { accountId: 'account-a', notes };
    }
    return { accountId: 'account-a', notes, rejectedIds: [] };
  };
  const store = getNotesSync('account-a');
  await store.sync();
  const { id } = store.createNote();
  store.updateNote(id, 'first');
  await store.sync();
  assert.equal(store.getState().storageError, true);
  store.updateNote(id, 'second');
  await store.sync();
  assert.deepEqual(requests[1], requests[0]);
  assert.equal(store.getState().notes[0].content, 'second');
  assert.ok(storage.getItem('relay.temporary-notes-outbox.account-a'));
  await store.sync();
  assert.deepEqual(requests[2], requests[0]);
  await store.sync();
  assert.notEqual(requests[3].operationId, requests[2].operationId);
  assert.equal(notes[0].content, 'second');
  assert.equal(storage.getItem('relay.temporary-notes-outbox.account-a'), null);
  assert.deepEqual(getNotesSync('account-b').getState().notes, []);
});

test('legacy notes remain in the browser until the current account confirms import', async () => {
  const note = { id: 'legacy', content: 'old note', createdAt: 1, updatedAt: 2 };
  let legacy = JSON.stringify({ version: 1, notes: [note] });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => key === LOCAL_NOTES_STORAGE_KEY ? legacy : null,
      setItem: (key, value) => { if (key === LOCAL_NOTES_STORAGE_KEY) legacy = value; },
    },
  });
  let acceptImport = false;
  globalThis.requestNotesForTest = async (_url, { method, headers, body }) => {
    if (method !== 'PATCH') return { accountId: 'account-b', notes: [] };
    assert.deepEqual(JSON.parse(body), { accountId: 'account-b', operationId: headers['x-relay-operation-id'], changes: [{ kind: 'import', note }] });
    return acceptImport
      ? { accountId: 'account-b', notes: [note], rejectedIds: [] }
      : { accountId: 'account-b', notes: [], rejectedIds: [note.id] };
  };
  const store = getNotesSync('account-b');
  await store.sync();
  assert.equal(store.getState().legacyCount, 1);
  assert.deepEqual(store.getState().notes, []);
  store.importLegacyNotes();
  await store.sync();
  assert.equal(store.getState().legacyCount, 1);
  assert.equal(store.getState().importPending, true);
  acceptImport = true;
  await store.sync();
  assert.equal(store.getState().legacyCount, 0);
  assert.deepEqual(store.getState().notes, [note]);
});

test('polling uses the signed-in session with cache disabled and drops another account response', async () => {
  const note = { id: 'account-c-note', content: 'private', createdAt: 1, updatedAt: 2 };
  let currentAccount = 'account-c';
  globalThis.requestNotesForTest = async (_url, options) => {
    assert.equal(options.cache, 'no-store');
    assert.equal(options.headers, undefined);
    return { accountId: currentAccount, notes: [note] };
  };
  const store = getNotesSync('account-d');
  await store.sync();
  assert.equal(store.getState().storageError, true);
  assert.deepEqual(store.getState().notes, []);
  currentAccount = 'account-d';
  await store.sync();
  assert.equal(store.getState().storageError, false);
  assert.deepEqual(store.getState().notes, [note]);
});

test('drafts and undo share the synchronized store and leaving the panel drops empty drafts', async () => {
  const accountId = 'account-draft';
  const requests = [];
  globalThis.requestNotesForTest = async (_url, { body }) => {
    if (body) requests.push(JSON.parse(body).changes);
    return { accountId, notes: [], rejectedIds: [] };
  };
  const store = getNotesSync(accountId);
  const unsubscribe = store.subscribe(() => {});
  await store.sync();
  const note = store.createNote();
  assert.equal(store.removeNote(note.id).id, note.id);
  store.restoreNote(note);
  assert.deepEqual(store.getState().notes, [note]);
  unsubscribe();
  assert.deepEqual(store.getState().notes, []);
  await store.sync();
  assert.deepEqual(requests, []);
});

test('a full backend pauses retries for blocked additions and prioritizes deletes', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const accountId = 'account-full';
  const makeNote = (id) => ({ id, content: id, createdAt: 1, updatedAt: 1 });
  const pending = Array.from({ length: 11 }, (_, index) => {
    const note = makeNote(`queued-${index}`);
    return { id: note.id, sequence: index + 1, change: { kind: 'save', note } };
  });
  const outbox = new Map([[`relay.temporary-notes-outbox.${accountId}`, JSON.stringify({ pending })]]);
  installSessionStorage(outbox);
  const remote = Array.from({ length: 10 }, (_, index) => makeNote(`synced-${index}`));
  const requests = [];
  globalThis.requestNotesForTest = async (_url, { body }) => {
    const { changes } = JSON.parse(body);
    requests.push(changes);
    return { accountId, notes: remote, rejectedIds: changes.filter(({ kind }) => kind === 'save').map(({ note }) => note.id) };
  };
  const store = getNotesSync(accountId);
  await store.sync();
  context.mock.timers.tick(5_000);
  assert.equal(requests.length, 1);
  assert.equal(store.getState().limitReached, true);

  store.removeNote('synced-0');
  await store.sync();
  assert.deepEqual(requests[1][0], { kind: 'delete', id: 'synced-0' });
});

test('an invalid legacy import from an older outbox releases the remaining queued edit', async () => {
  const accountId = 'account-recovery';
  const savedNote = { id: 'saved', content: 'keep this edit', createdAt: 1, updatedAt: 2 };
  const staleImport = { id: 'old', content: 'original legacy entry', createdAt: -1, updatedAt: 2 };
  const entries = [
    { id: savedNote.id, sequence: 1, change: { kind: 'save', note: savedNote } },
    { id: staleImport.id, sequence: 2, change: { kind: 'import', note: staleImport } },
  ];
  const invalidBatchId = 'a5d2a854-952d-47f9-8222-d691c6b7c710';
  installSessionStorage().setItem(`relay.temporary-notes-outbox.${accountId}`, JSON.stringify({
    pending: entries, inFlight: { operationId: invalidBatchId, entries },
  }));
  globalThis.requestNotesForTest = async (_url, { headers, body }) => {
    assert.notEqual(headers['x-relay-operation-id'], invalidBatchId);
    assert.deepEqual(JSON.parse(body).changes, [entries[0].change]);
    return { accountId, notes: [savedNote], rejectedIds: [] };
  };
  const store = getNotesSync(accountId);
  await store.sync();
  assert.equal(store.getState().storageError, false);
  assert.equal(store.getState().importPending, false);
  assert.deepEqual(store.getState().notes, [savedNote]);
});
