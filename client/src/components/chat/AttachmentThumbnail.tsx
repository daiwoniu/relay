import type { AttachmentDraft } from './attachment-drafts';
import FileTypeIcon from '../messages/FileTypeIcon';
import { useAttachmentThumbnail } from '../messages/useAttachmentThumbnail';

export default function AttachmentThumbnail({ attachment }: { attachment: AttachmentDraft }) {
  const readyImagePath = attachment.kind === 'uploaded_file' && attachment.status === 'ready'
    && attachment.mimeType.startsWith('image/') && !attachment.previewUrl
    ? attachment.path
    : null;
  const remotePreview = useAttachmentThumbnail(readyImagePath);
  const image = attachment.kind === 'uploaded_file' && attachment.mimeType.startsWith('image/')
    ? attachment.previewUrl || remotePreview
    : undefined;
  return (
    <span className="relative flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]">
      {image ? <img src={image} alt="" className="h-full w-full object-cover" /> : <FileTypeIcon filePath={attachment.name} size={17} />}
      {attachment.status === 'uploading' && (
        <span className="absolute inset-x-0 bottom-0 h-1 bg-black/20"><span className="block h-full bg-[var(--color-primary)]" style={{ width: `${attachment.progress}%` }} /></span>
      )}
    </span>
  );
}
