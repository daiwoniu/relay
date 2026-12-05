import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type LoginWindowState = 'open' | 'background' | 'checking';
export type LoginWindowProcess = { pid: number; marker: string; onExit: (callback: () => void) => void };
export type LoginWindow = {
  open: (edge: string, folder: string, url: string) => Promise<LoginWindowProcess>;
  check: (edge: string, folder: string, process: LoginWindowProcess, close?: boolean) => Promise<'closed' | 'open' | 'background'>;
};

const runFile = promisify(execFile);
const inspectWindow = String.raw`
$ErrorActionPreference = 'Stop'
$targetId = [int]$env:RELAY_WECHAT_WINDOW_PID
$edge = $env:RELAY_WECHAT_WINDOW_EDGE
$profile = [regex]::Escape('--user-data-dir=' + $env:RELAY_WECHAT_WINDOW_PROFILE)
$marker = [regex]::Escape('--relay-wechat-login=' + $env:RELAY_WECHAT_WINDOW_MARKER)
$info = Get-CimInstance Win32_Process -Filter "ProcessId = $targetId"
if (!$info) { 'closed'; exit }
if ($info.ExecutablePath -ne $edge -or
    $info.CommandLine -notmatch ('(?:^|\s)(?:"' + $profile + '"|' + $profile + ')(?=\s|$)') -or
    $info.CommandLine -notmatch ('(?:^|\s)' + $marker + '(?=\s|$)') -or
    $info.CommandLine -notmatch '(?:^|\s)--new-window(?=\s|$)' -or
    $info.CommandLine -match '(?:^|\s)--(?:headless|type)(?:=|\s|$)') { throw 'Unexpected process identity' }
$browser = Get-Process -Id $targetId -ErrorAction SilentlyContinue
if (!$browser) { 'closed'; exit }
$creationTime = ([datetime]$info.CreationDate).ToUniversalTime()
if ([math]::Abs(($browser.StartTime.ToUniversalTime() - $creationTime).TotalSeconds) -gt 1) {
    throw 'Process identity changed'
}
if ($env:RELAY_WECHAT_WINDOW_CLOSE -eq '1') {
    if ($browser.MainWindowHandle -ne [IntPtr]::Zero) {
        [void]$browser.CloseMainWindow()
        if ($browser.WaitForExit(2000)) { 'closed'; exit }
    }
    $browser.Refresh()
    if ($browser.HasExited) { 'closed'; exit }
    if ($browser.MainWindowHandle -eq [IntPtr]::Zero) {
        $browser.Kill()
        if ($browser.WaitForExit(2000)) { 'closed'; exit }
    }
}
$browser.Refresh()
if ($browser.HasExited) { 'closed' }
elseif ($browser.MainWindowHandle -ne [IntPtr]::Zero) { 'open' }
else { 'background' }
`;

export const windowsLoginWindow: LoginWindow = {
  async open(edge, folder, url) {
    if (process.platform !== 'win32') throw new Error('Windows required');
    const marker = randomUUID();
    const child = spawn(edge, ['--user-data-dir=' + folder, '--relay-wechat-login=' + marker, '--no-first-run', '--disable-background-mode', '--new-window', url],
      { stdio: 'ignore', detached: true });
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    return { pid: child.pid!, marker, onExit(callback) {
      child.once('exit', callback);
      if (child.exitCode !== null || child.signalCode !== null) callback();
    } };
  },
  async check(edge, folder, browser, close = false) {
    if (process.platform !== 'win32') throw new Error('Windows required');
    const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const { stdout } = await runFile(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', inspectWindow], {
      windowsHide: true, timeout: 8000, maxBuffer: 8192,
      env: { ...process.env, RELAY_WECHAT_WINDOW_PID: String(browser.pid), RELAY_WECHAT_WINDOW_MARKER: browser.marker, RELAY_WECHAT_WINDOW_EDGE: edge,
        RELAY_WECHAT_WINDOW_PROFILE: folder, RELAY_WECHAT_WINDOW_CLOSE: close ? '1' : '0' },
    });
    const reply = stdout.trim();
    if (reply !== 'closed' && reply !== 'open' && reply !== 'background') throw new Error('Unknown window state');
    return reply;
  },
};
