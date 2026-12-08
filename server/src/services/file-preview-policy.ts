import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StorageContractError } from '../storage/command-boundary.js';

export class UnverifiedFileLinksError extends StorageContractError {
  constructor() { super('CONFLICT'); }
}

export const unverifiedFileLinksMessage = '此文件有硬链接，Relay 无法确认全部链接都在同一目录。请在项目目录内普通复制一份文件，再打开副本。';

const privateUploadFolders = new Set(['.incoming', '.promotions', '.quarantine', '.trash-quarantine', '.cleanup']);

export function assertOutsidePrivateUploadPaths(...filenames: string[]): void {
  for (const filename of filenames) {
    const parts = path.resolve(filename).toLowerCase().split(path.sep);
    if (parts.some((part, index) => part === '.relay_upload' && privateUploadFolders.has(parts[index + 1] ?? ''))) {
      throw new StorageContractError('FORBIDDEN');
    }
  }
}

export type FileSnapshot = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs' | 'nlink'>;

export function sameFileSnapshot(a: FileSnapshot, b: FileSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;
}

// Use only an already-authorized directory. A complete, stable census proves
// there are no remaining names for this inode outside that directory.
export async function verifyLocalFileLinks(
  filename: string,
  file: BigIntStats,
  isAuthorizedDirectory: (directory: string) => boolean | Promise<boolean>,
): Promise<void> {
  if (file.nlink === 1n) return;
  if (file.nlink < 2n || file.ino === 0n) throw new UnverifiedFileLinksError();

  const parent = path.dirname(filename);
  if (!await isAuthorizedDirectory(parent)) throw new UnverifiedFileLinksError();
  try {
    const before = await fs.lstat(parent, { bigint: true });
    if (!before.isDirectory() || await fs.realpath(parent) !== parent) throw new UnverifiedFileLinksError();
    const entries = await fs.opendir(parent);
    const linkedNames = new Set<string>();
    let visited = 0;
    for await (const entry of entries) {
      if (++visited > 1024) throw new UnverifiedFileLinksError();
      if (!entry.isFile()) continue;
      const stat = await fs.lstat(path.join(parent, entry.name), { bigint: true });
      if (stat.isFile() && sameFileSnapshot(file, stat)) linkedNames.add(entry.name);
    }
    const after = await fs.lstat(parent, { bigint: true });
    const current = await fs.lstat(filename, { bigint: true });
    if (BigInt(linkedNames.size) === file.nlink && after.isDirectory() && sameFileSnapshot(before, after)
      && current.isFile() && sameFileSnapshot(file, current) && await fs.realpath(parent) === parent) return;
  } catch {
    // An unreadable or changing directory cannot prove where the other links are.
  }
  throw new UnverifiedFileLinksError();
}
