import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, statfs, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { safeFetch, safeFetchMedia } from '../sources/safe-fetch.js';
import type { NewsItemInput } from '../types.js';
import { decodeSnapshotPage, pageSnapshot, snapshotBody, snapshotUrl } from './source-content.js';
import type { NewsSnapshot, SnapshotAsset, SnapshotBlock, SnapshotDraft, SnapshotIssueCode, SnapshotMediaKind } from './types.js';

const MIB = 1024 * 1024;
const MAX_MEDIA_BYTES = 512 * MIB;
const MAX_ASSETS = 12;
const MEDIA_BATCH_SIZE = 3;
const ASSET_KEY = /^[a-f0-9]{64}$/;
const mediaTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif', 'video/mp4', 'video/webm']);
export const archiveAssetHeader = 'x-relay-news-snapshot-asset';
const archiveDir = (root: string) => join(root, 'snapshot-media');
const isRestricted = (status: number) => [401, 403, 451].includes(status);

class SnapshotMediaError extends Error {
  constructor(readonly code: SnapshotIssueCode) { super(code); }
}

function assetType(body: Buffer, kind: SnapshotMediaKind): string | null {
  const header = body.subarray(0, 16);
  if (kind === 'video') {
    if (header.toString('ascii', 4, 8) === 'ftyp' && !/^avi[fs]/.test(header.toString('ascii', 8, 12))) return 'video/mp4';
    if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && body.subarray(0, 512).includes('webm')) return 'video/webm';
    return null;
  }
  if (header.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (/^GIF8[79]a/.test(header.toString('ascii'))) return 'image/gif';
  if (header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (header.toString('ascii', 4, 8) === 'ftyp' && /^avi[fs]/.test(header.toString('ascii', 8, 12))) return 'image/avif';
  return null;
}

export function snapshotFromItem(item: NewsItemInput, capturedAt = item.firstFetchedAt): NewsSnapshot {
  return { id: item.id, title: item.title, url: item.url, description: item.description,
    capturedAt, body: item.description ?? '', partial: true, assets: [] };
}

export function enrichSnapshot(saved: NewsSnapshot | null, candidate: NewsSnapshot): NewsSnapshot {
  if (!saved) return candidate;
  const unique = new Map([...saved.assets, ...candidate.assets].map((asset) => [asset.key, asset]));
  const assets = [...unique.values()].slice(0, MAX_ASSETS);
  const useCandidateBody = candidate.body && (candidate.bodyComplete || !candidate.partial || candidate.body.length > saved.body.length
    || (candidate.blocks?.length && candidate.body === saved.body));
  const selected = useCandidateBody ? candidate : saved;
  const { body, bodyComplete } = selected;
  const inlineCount = (snapshot: NewsSnapshot) => snapshot.blocks?.filter(({ kind }) => kind === 'media').length ?? 0;
  const keepLayout = candidate.partial && candidate.body === saved.body && inlineCount(saved) > inlineCount(candidate);
  const blocks = keepLayout ? saved.blocks : selected.blocks;
  const overflow = unique.size > MAX_ASSETS;
  const partial = (useCandidateBody ? candidate.partial : saved.partial && candidate.partial) || overflow;
  const issues = overflow ? [...new Set<SnapshotIssueCode>([...(candidate.issues ?? []), 'media_count_limit'])] : candidate.issues;
  const layoutAttempted = candidate.layoutAttempted || saved.layoutAttempted;
  const videoExpected = candidate.videoExpected || saved.videoExpected;
  if (body === saved.body && blocks === saved.blocks && bodyComplete === saved.bodyComplete
    && assets.length === saved.assets.length && partial === saved.partial) {
    return { ...saved, layoutAttempted, videoExpected, attemptedAt: candidate.attemptedAt ?? saved.attemptedAt, issues: issues ?? saved.issues };
  }
  return { ...candidate, body, blocks, bodyComplete, layoutAttempted, videoExpected, partial, assets, issues };
}

export class NewsArchive {
  private usedBytes: number | undefined;
  private mediaTail = Promise.resolve();
  constructor(private readonly root: string, private readonly fetchMedia = safeFetchMedia) {}

  async capture(item: NewsItemInput, draft: SnapshotDraft | undefined, enrich: boolean, signal: AbortSignal): Promise<NewsSnapshot> {
    const url = snapshotUrl(item.url, item.url);
    const issues = new Set<SnapshotIssueCode>();
    let content = draft;
    if (enrich && url && (!content || content.partial) && !signal.aborted) {
      try {
        const page = await safeFetch(url.href, { allowedHosts: [url.hostname], accept: 'text/html,application/xhtml+xml', signal, timeoutMs: 2500 });
        const type = page.headers['content-type'] ?? '';
        if (page.status === 200 && /^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(type)) {
          const original = pageSnapshot(decodeSnapshotPage(page.body, type), url.href);
          if (original) {
            const best = !content || original.body.length >= content.body.length ? original : content;
            const supplementary = best === original ? content : original;
            content = { ...best, media: [...(best.media ?? []), ...(supplementary?.media ?? [])] };
          } else issues.add('original_unavailable');
        } else issues.add(isRestricted(page.status) ? 'original_restricted' : 'original_unavailable');
      } catch { issues.add(signal.aborted ? 'budget_exhausted' : 'original_unavailable'); }
    }
    const assets: SnapshotAsset[] = [];
    const assetKeys = new Map<string, string>();
    const media = [...new Map((content?.media ?? []).map((entry) => [entry.url, entry])).values()];
    let partial = !content || content.partial || media.length > MAX_ASSETS;
    if (media.length > MAX_ASSETS) issues.add('media_count_limit');
    if ((!enrich && media.length) || signal.aborted) issues.add('budget_exhausted');
    if (draft?.videoExpected && !media.some((entry) => entry.kind === 'video')) {
      issues.add('video_not_found');
      partial = true;
    }
    let received = 0;
    if (enrich && url) for (let offset = 0; offset < Math.min(media.length, MAX_ASSETS); offset += MEDIA_BATCH_SIZE) {
      if (signal.aborted) { issues.add('budget_exhausted'); break; }
      const batch = media.slice(offset, Math.min(offset + MEDIA_BATCH_SIZE, MAX_ASSETS));
      const results = await Promise.allSettled(batch.map((entry) => this.saveAsset(entry.url, url.href, entry.kind, signal)));
      for (const [index, result] of results.entries()) {
        if (result.status === 'rejected') {
          const error: unknown = result.reason;
          issues.add(error instanceof SnapshotMediaError ? error.code
            : signal.aborted ? 'budget_exhausted' : error instanceof RangeError ? 'media_too_large' : 'media_unavailable');
          continue;
        }
        const asset = result.value;
        received++;
        assetKeys.set(batch[index]!.url, asset.key);
        if (!assets.some(({ key }) => key === asset.key)) assets.push(asset);
      }
    }
    if (received < media.length) partial = true;
    const capturedAt = Date.now();
    const body = snapshotBody(content?.body || item.description || '');
    const blocks = content?.blocks?.flatMap((block): SnapshotBlock[] => {
      if (block.kind !== 'media') return [block];
      const key = assetKeys.get(block.url);
      return key ? [{ kind: 'media', key }] : [];
    });
    if (!body && !assets.length) issues.add('no_body');
    return { ...snapshotFromItem(item, capturedAt), ...(enrich ? { attemptedAt: capturedAt } : {}),
      body, partial, assets, ...(blocks?.length ? { blocks, bodyComplete: !content?.partial } : {}),
      ...(enrich ? { layoutAttempted: true } : {}),
      ...(draft?.videoExpected ? { videoExpected: true } : {}),
      ...(issues.size ? { issues: [...issues] } : {}) };
  }

  private async saveAsset(input: string, base: string, kind: SnapshotMediaKind, signal: AbortSignal): Promise<SnapshotAsset> {
    signal.throwIfAborted();
    const url = snapshotUrl(input, base);
    if (!url) throw new SnapshotMediaError('media_unsupported');
    if ((this.usedBytes ?? 0) >= MAX_MEDIA_BYTES) throw new SnapshotMediaError('media_capacity');
    const response = await this.fetchMedia(url.href, { allowedHosts: [url.hostname], signal,
      accept: kind === 'image' ? 'image/*' : 'video/*', maxBytes: (kind === 'image' ? 3 : 16) * MIB });
    if (response.status !== 200) throw new SnapshotMediaError(isRestricted(response.status) ? 'media_restricted' : 'media_unavailable');
    const contentType = assetType(response.body, kind);
    if (!contentType) throw new SnapshotMediaError('media_unsupported');
    const saved = this.mediaTail.then(() => this.storeAsset(response.body, kind, contentType, signal));
    this.mediaTail = saved.then(() => undefined, () => undefined);
    return saved;
  }

  private async storeAsset(body: Buffer, kind: SnapshotMediaKind, contentType: string, signal: AbortSignal): Promise<SnapshotAsset> {
    signal.throwIfAborted();
    const dir = archiveDir(this.root);
    if (this.usedBytes === undefined) {
      await mkdir(dir, { recursive: true });
      if (!(await lstat(dir)).isDirectory()) throw new SnapshotMediaError('media_unavailable');
      let bytes = 0;
      for (const file of await readdir(dir, { withFileTypes: true })) if (file.isFile() && ASSET_KEY.test(file.name)) {
        bytes += (await lstat(join(dir, file.name))).size;
      }
      this.usedBytes = bytes;
    }
    const { length: size } = body;
    const key = createHash('sha256').update(body).digest('hex');
    const filename = join(dir, key);
    const existing = await lstat(filename).catch(() => null);
    if (existing?.isFile() && existing.size === size) return { key, kind, contentType, size };
    if (existing) throw new SnapshotMediaError('media_unavailable');
    if (this.usedBytes + size > MAX_MEDIA_BYTES) throw new SnapshotMediaError('media_capacity');
    const disk = await statfs(dir);
    if (disk.bavail * disk.bsize < 256 * MIB + size) throw new SnapshotMediaError('media_capacity');
    const temporary = join(dir, `.partial-${randomUUID()}`);
    try {
      await writeFile(temporary, body, { flag: 'wx', signal });
      await rename(temporary, filename);
      this.usedBytes += size;
      return { key, kind, contentType, size };
    } finally { await unlink(temporary).catch(() => {}); }
  }
}

export async function serveArchivedAsset(root: string, descriptor: string, range: string | null): Promise<Response> {
  const [key, contentType, sizeText] = descriptor.split(' ');
  const size = Number(sizeText);
  if (!key || !ASSET_KEY.test(key) || !contentType || !mediaTypes.has(contentType) || !Number.isSafeInteger(size) || size < 1 || size > 16 * MIB) return new Response(null, { status: 404 });
  const filename = join(archiveDir(root), key);
  const parent = await lstat(archiveDir(root)).catch(() => null);
  if (!parent?.isDirectory()) return new Response(null, { status: 404 });
  const stat = await lstat(filename).catch(() => null);
  if (!stat?.isFile() || stat.size !== size) return new Response(null, { status: 404 });
  const headers = new Headers({ 'Content-Type': contentType, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff' });
  let start = 0, end = size - 1;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const first = match?.[1] ?? '', last = match?.[2] ?? '';
    start = first ? Number(first) : Math.max(0, size - Number(last));
    if (first && last) end = Math.min(end, Number(last));
    if (!match || (!first && !last) || !Number.isSafeInteger(start) || start > end) {
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  headers.set('Content-Length', String(end - start + 1));
  return new Response(Readable.toWeb(createReadStream(filename, { start, end })) as ReadableStream<Uint8Array>,
    { status: range ? 206 : 200, headers });
}
