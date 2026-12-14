import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , command, ...args] = process.argv;
const commands = {
  setup: ['setup.mjs'],
  start: ['launcher-host.mjs'],
  dev: ['launcher-host.mjs', '--dev'],
  restart: ['launcher-host.mjs', '--restart'],
  stop: ['start.mjs', '--stop'],
  check: ['start.mjs', '--check-only'],
};
if (!Object.prototype.hasOwnProperty.call(commands, command)) throw new Error(`未知 Relay 命令：${command}`);

const scripts = path.dirname(fileURLToPath(import.meta.url));
const [entry, ...flags] = commands[command];
const entryPath = path.join(scripts, entry);

function run(executable, argv) {
  return new Promise((resolve, reject) => {
    // The Windows console also delivers Ctrl+C and Ctrl+Break to the child.
    const keepWaiting = () => {};
    const signals = ['SIGINT', 'SIGBREAK'];
    for (const signal of signals) process.on(signal, keepWaiting);
    const child = spawn(executable, argv, { stdio: 'inherit', windowsHide: process.env.RELAY_BACKGROUND_HOST === '1' });
    child.once('error', reject);
    child.once('close', code => {
      for (const signal of signals) process.off(signal, keepWaiting);
      resolve(code ?? 1);
    });
  });
}

async function main() {
  if (process.platform === 'win32') {
    const managedDirectory = path.resolve(scripts, '..', '.relay-setup', 'runtime');
    const node = path.join(managedDirectory, 'node.exe');
    const npm = path.join(managedDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    const probe = path.join(scripts, 'check-node-runtime.mjs');
    if (existsSync(node) && existsSync(npm) && existsSync(path.join(managedDirectory, 'npm.cmd'))
      && spawnSync(node, [probe], { stdio: 'ignore', timeout: 5000 }).status === 0) {
      process.env.PATH = `${managedDirectory}${path.delimiter}${process.env.PATH || ''}`;
      process.env.npm_execpath = npm;
      process.env.npm_node_execpath = node;
      if (node.toLowerCase() !== process.execPath.toLowerCase()) {
        return run(node, [entryPath, ...flags, ...args]);
      }
    } else if (command === 'setup') {
      let options;
      try {
        const { parseSetupArguments } = await import('./lib/setup-core.mjs');
        options = parseSetupArguments(args);
      } catch {
        // Let the original setup entry report argument errors.
      }
      if (options && !options.help && !options.checkOnly && !options.managedRecovery
        && spawnSync(process.execPath, [probe], { stdio: 'ignore', timeout: 5000 }).status !== 0) {
        const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32',
          'WindowsPowerShell', 'v1.0', 'powershell.exe');
        return run(powershell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
          path.join(scripts, 'relay.ps1'), 'setup', ...args]);
      }
    }
  }

  process.argv = [process.execPath, entryPath, ...flags, ...args];
  await import(new URL(entry, import.meta.url));
  return process.exitCode;
}

process.exitCode = await main();
