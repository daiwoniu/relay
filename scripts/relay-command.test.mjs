import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const system32 = path.join(systemRoot, 'System32');
const powershell = path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windowsOnly = process.platform !== 'win32';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay runtime '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const directory = path.join(root, 'scripts');
  fs.mkdirSync(path.join(directory, 'lib'), { recursive: true });
  for (const file of ['relay-command.mjs', 'relay.ps1', 'check-node-runtime.mjs', 'lib/storage-runtime.mjs', 'lib/setup-core.mjs']) {
    fs.copyFileSync(path.join(scripts, file), path.join(directory, file));
  }
  const entry = 'console.log(JSON.stringify({ version: process.version, sqlite: process.versions.sqlite, node: process.execPath, npm: process.env.npm_execpath, args: process.argv.slice(2) }));';
  for (const file of ['setup.mjs', 'launcher-host.mjs', 'start.mjs']) fs.writeFileSync(path.join(directory, file), entry);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path'));
  env.Path = system32;
  const run = (exe, args) => spawnSync(exe, args, { cwd: root, env, encoding: 'utf8', timeout: 180_000 });
  return {
    root,
    runtime: path.join(root, '.relay-setup', 'runtime'),
    shell: (...args) => run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/relay.ps1', ...args]),
    npmEntry: (...args) => run(process.execPath, ['scripts/relay-command.mjs', ...args]),
  };
}

function resultOf(result) {
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1));
}

test('Windows setup help and check-only work without changing a clean checkout', { skip: windowsOnly }, t => {
  const project = fixture(t);
  const help = project.shell('setup', '--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--check-only/);
  assert.equal(project.shell('setup', '--check-only').status, 1);
  assert.equal(fs.existsSync(path.dirname(project.runtime)), false);
});

test('Windows PowerShell and npm entries reuse the project Node and propagate arguments', { skip: windowsOnly }, t => {
  const project = fixture(t);
  const npmDirectory = path.join(project.runtime, 'node_modules', 'npm', 'bin');
  const node = path.join(project.runtime, 'node.exe');
  const npm = path.join(npmDirectory, 'npm-cli.js');
  fs.mkdirSync(npmDirectory, { recursive: true });
  fs.copyFileSync(process.execPath, node);
  fs.writeFileSync(npm, '');
  fs.writeFileSync(path.join(project.runtime, 'npm.cmd'), '');

  const setup = resultOf(project.shell('setup', '--registry=china'));
  assert.equal(setup.node, node);
  assert.equal(setup.npm, npm);
  assert.deepEqual(setup.args, ['--registry=china']);
  const dev = resultOf(project.npmEntry('dev', '--lan'));
  assert.equal(dev.node, node);
  assert.equal(dev.npm, npm);
  assert.deepEqual(dev.args, ['--dev', '--lan']);
});

test('Windows setup downloads and validates Node on a checkout with no system runtime', {
  skip: windowsOnly || process.env.RELAY_TEST_NODE_DOWNLOAD !== '1',
}, t => {
  const project = fixture(t);
  // Prevent the npm entry's Node from passing the runtime probe until setup installs its copy.
  fs.appendFileSync(path.join(project.root, 'scripts', 'check-node-runtime.mjs'), '\nif (!process.execPath.includes(".relay-setup")) process.exit(1);\n');
  const setup = resultOf(project.npmEntry('setup', '--registry=china'));
  assert.equal(setup.version, 'v24.18.0');
  assert.equal(setup.sqlite, '3.53.1');
  assert.equal(setup.node, path.join(project.runtime, 'node.exe'));
  assert.deepEqual(setup.args, ['--registry=china']);
  const start = resultOf(project.shell('start'));
  assert.equal(start.node, setup.node);
  assert.equal(start.npm, setup.npm);
});
