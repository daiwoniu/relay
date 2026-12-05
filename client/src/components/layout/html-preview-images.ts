import { resolveMarkdownReference } from './file-preview-view.ts';

const MAX_LOCAL_IMAGES = 24;
const MAX_INLINE_BYTES = 20 * 1024 * 1024;
const INLINE_IMAGE_BATCH_SIZE = 2;

export interface HtmlPreviewImages {
  origins: readonly string[];
  inline: readonly (readonly [sources: readonly string[], dataUrl: string])[];
}

export function planHtmlPreviewImages(sources: Iterable<string>, sourcePath: string, relayOrigin: string) {
  const relayHost = new URL(relayOrigin).hostname;
  const origins = new Set<string>();
  const local = new Map<string, string[]>();
  for (const source of new Set(sources)) {
    const value = source.trim();
    if (/^https:\/\//i.test(value)) {
      try {
        const url = new URL(value);
        if (url.hostname !== relayHost && /^https:\/\/(?:[a-z\d.-]+|\[[a-f\d:.]+\])(?::\d+)?$/i.test(url.origin)) {
          origins.add(url.origin);
        }
      } catch {
        // A malformed URL stays subject to the default image policy.
      }
      continue;
    }
    if (!value || !sourcePath) continue;
    try {
      if (/^[\\/]|^[a-z][a-z\d+.-]*:/i.test(decodeURIComponent(value.split(/[?#]/, 1)[0]))) continue;
    } catch {
      continue;
    }
    const reference = resolveMarkdownReference(sourcePath, value);
    if (reference.kind !== 'file' || reference.target.startsWith('//')) continue;
    if (!/^(?:[a-z]:\/|\/)/i.test(reference.target)) continue;
    const aliases = local.get(reference.target);
    if (aliases) aliases.push(source);
    else if (local.size < MAX_LOCAL_IMAGES) local.set(reference.target, [source]);
  }
  return { origins: [...origins], local };
}

export async function loadHtmlPreviewImages(
  local: ReadonlyMap<string, readonly string[]>,
  readImage: (path: string) => Promise<Blob>,
  toDataUrl: (blob: Blob) => Promise<string>,
  signal: AbortSignal,
): Promise<HtmlPreviewImages['inline']> {
  const inline: Array<HtmlPreviewImages['inline'][number]> = [];
  const entries = [...local];
  let remainingBytes = MAX_INLINE_BYTES;
  for (let offset = 0; offset < entries.length && remainingBytes > 0; offset += INLINE_IMAGE_BATCH_SIZE) {
    signal.throwIfAborted();
    const batch = entries.slice(offset, offset + INLINE_IMAGE_BATCH_SIZE);
    const images = await Promise.allSettled(batch.map(([path]) => readImage(path)));
    signal.throwIfAborted();
    for (const [index, image] of images.entries()) {
      if (image.status !== 'fulfilled' || image.value.size > remainingBytes) continue;
      try {
        const dataUrl = await toDataUrl(image.value);
        signal.throwIfAborted();
        inline.push([batch[index][1], dataUrl]);
        remainingBytes -= image.value.size;
      } catch {
        signal.throwIfAborted();
      }
    }
  }
  return inline;
}
