import { spawn } from 'node:child_process';
import path from 'node:path';

export function canRevealInExplorer(filePath: string): boolean {
  return process.platform === 'win32' && /^[a-z]:[\\/][^:"\x00-\x1f]+$/i.test(filePath);
}

/** Resolve when Windows starts Explorer. The resulting window is outside Relay. */
export function revealInExplorer(filePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !canRevealInExplorer(filePath)) {
      reject(new Error('EXPLORER_UNAVAILABLE'));
      return;
    }
    // Explorer parses its comma-delimited command line directly. Quote only the validated path.
    const child = spawn(path.win32.join(systemRoot, 'explorer.exe'), [`/select,"${filePath}"`], {
      stdio: 'ignore',
      detached: true,
      windowsVerbatimArguments: true,
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}
