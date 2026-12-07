import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { JsonRpcCore } from '../engine/json-rpc/core.js';
import { StdioAcpTransport } from '../engine/transports/stdio-acp.js';
import { OpenCodeProcessManager } from '../opencode/process-manager.js';
import type { EngineStatusDto } from '../contracts/index.js';

const runFile = promisify(execFile);
const probeTimeoutMs = 8_000;
const acpArgs = ['--acp'];

export function findDoubaoExecutable(env = process.env, platform = process.platform): string | null {
  const executable = platform === 'win32' ? 'doubao.exe' : 'doubao';
  const appData = platform === 'win32' ? env.LOCALAPPDATA
    : platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  const officialRuntime = appData ? path.join(appData, 'doubao_cli', 'app', 'current', executable) : null;
  if (officialRuntime && existsSync(officialRuntime)) return officialRuntime;
  return (env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)
    .map(directory => path.join(directory, executable)).find(candidate => existsSync(candidate)) ?? null;
}

function createTransport(cwd: string) {
  const command = findDoubaoExecutable();
  if (!command) throw new Error('DOUBAO_CLI_NOT_INSTALLED');
  return new StdioAcpTransport({ command, args: acpArgs, cwd });
}

export const doubaoProcessManager = new OpenCodeProcessManager({
  createTransport,
  createDiscoveryTransport: createTransport,
  readVersion: () => null,
});

type DoubaoStatus = {
  available: boolean;
  installed: boolean;
  version?: string;
  code: string;
  message: string;
  availabilityStage: EngineStatusDto['availabilityStage'];
};

const missing: DoubaoStatus = {
  available: false,
  installed: false,
  code: 'DOUBAO_CLI_NOT_INSTALLED',
  message: '未检测到豆包 CLI，请先安装 @bytedance/doubao-cli',
  availabilityStage: 'not_installed',
};
let current: DoubaoStatus = missing;
let checkedAt = 0;
let checkedExecutable: string | null = null;
let pending: Promise<DoubaoStatus> | null = null;

export function getDoubaoAvailability() {
  return current;
}

async function probe(command: string): Promise<DoubaoStatus> {
  const versionResult = await runFile(command, ['--version'], { windowsHide: true, timeout: probeTimeoutMs, maxBuffer: 64 * 1024 }).catch(() => null);
  const version = versionResult?.stdout.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  try {
    await runFile(command, ['auth', 'status'], { windowsHide: true, timeout: probeTimeoutMs, maxBuffer: 64 * 1024 });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 4) {
      return { available: false, installed: true, version, code: 'DOUBAO_AUTH_REQUIRED',
        message: '请在 Relay 主机上运行 doubao login', availabilityStage: 'installed_auth_required' };
    }
    return { available: false, installed: true, version, code: 'DOUBAO_AUTH_CHECK_FAILED',
      message: '豆包登录状态检测失败，请在主机上运行 doubao auth status 查看原因', availabilityStage: 'readiness_failed' };
  }
  const transport = new StdioAcpTransport({ command, args: acpArgs, cwd: os.tmpdir(), startupTimeoutMs: probeTimeoutMs });
  const rpc = new JsonRpcCore(transport, { defaultTimeoutMs: probeTimeoutMs });
  try {
    await new Promise<void>((resolve, reject) => {
      if (transport.state === 'open') return resolve();
      if (transport.state === 'closed') return reject(new Error('DOUBAO_ACP_CLOSED'));
      const offOpen = transport.onOpen(() => { cleanup(); resolve(); });
      const offError = transport.onError((error) => { cleanup(); reject(error); });
      const offClose = transport.onClose(() => { cleanup(); reject(new Error('DOUBAO_ACP_CLOSED')); });
      function cleanup() { offOpen(); offError(); offClose(); }
    });
    const result = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'relay', version: '1.0.0' },
    }) as { protocolVersion?: unknown } | null;
    if (result?.protocolVersion !== 1) throw new Error('DOUBAO_ACP_INCOMPATIBLE');
    return { available: true, installed: true, version, code: 'DOUBAO_READY', message: '豆包可用', availabilityStage: 'ready' };
  } catch {
    return { available: false, installed: true, version, code: 'DOUBAO_ACP_NOT_READY',
      message: '豆包 CLI 未通过 ACP 检查，请确认安装版本支持 doubao --acp', availabilityStage: 'readiness_failed' };
  } finally {
    rpc.close();
    await transport.closeAndWait(true).catch(() => undefined);
  }
}

export async function inspectDoubaoStatus(): Promise<DoubaoStatus> {
  if (pending) return pending;
  const executable = findDoubaoExecutable();
  if (!executable) {
    checkedExecutable = null;
    return current = missing;
  }
  if (executable === checkedExecutable && Date.now() - checkedAt < 30_000) return current;
  pending = probe(executable).then(status => {
    checkedExecutable = executable;
    checkedAt = Date.now();
    return current = status;
  }).finally(() => { pending = null; });
  return pending;
}
