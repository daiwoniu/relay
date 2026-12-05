import { lstat, mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const dataDirectory = resolve(import.meta.dirname, '..', '..', 'data');

export async function ensureBrowserProfile(name: string, dataRoot = dataDirectory): Promise<string> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('浏览器配置名称无效');
  await mkdir(dataRoot, { recursive: true });
  if (!(await lstat(dataRoot)).isDirectory()) throw new Error('Relay 数据目录不可用');
  const parent = await realpath(dataRoot);
  const directory = join(parent, name);
  await mkdir(directory, { recursive: true });
  const info = await lstat(directory);
  const canonical = await realpath(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || canonical !== directory || dirname(canonical) !== parent) {
    throw new Error('专用浏览器目录无效');
  }
  return canonical;
}
