import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureBrowserProfile } from './profile.js';

test('browser tasks reuse the same private profile and reject an existing directory link', async t => {
  const sandbox = await mkdtemp(join(tmpdir(), 'relay-browser-profile-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'data');
  await assert.rejects(ensureBrowserProfile('../other-profile', root), /名称无效/);
  const first = await ensureBrowserProfile('site-profile', root);
  assert.equal(first, join(await realpath(root), 'site-profile'));
  assert.equal(await ensureBrowserProfile('site-profile', root), first);

  await rm(first, { recursive: true });
  const unrelated = join(sandbox, 'other-profile');
  await mkdir(unrelated);
  await symlink(unrelated, first, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(ensureBrowserProfile('site-profile', root), /目录无效/);
});
