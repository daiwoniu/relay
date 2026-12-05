import { useEffect, useState } from 'react';
import { readInlineImagePreviewSource } from '../../api/filesystem';

export function useAttachmentThumbnail(path: string | null): string | undefined {
  const [preview, setPreview] = useState<{ path: string; url: string }>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void readInlineImagePreviewSource(path, { signal: controller.signal }).then(blob => {
      if (controller.signal.aborted) return;
      objectUrl = URL.createObjectURL(blob);
      setPreview({ path, url: objectUrl });
    }).catch(() => undefined);
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setPreview(current => current?.url === objectUrl ? undefined : current);
    };
  }, [path]);
  return preview?.path === path ? preview.url : undefined;
}
