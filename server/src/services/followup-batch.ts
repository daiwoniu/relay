import { MessageAttachmentDtoSchema, type MessageAttachmentDto } from '../contracts/index.js';
import type { SessionFollowupRecord } from '../db/session-followups.js';
import { serializeMessageMetadata } from '../message-metadata.js';
import { StorageContractError } from '../storage/command-boundary.js';

/** Build the same FIFO prefix at dispatch and at the storage transaction boundary. */
export function buildFollowupBatch(records: readonly SessionFollowupRecord[], resume = false) {
  const first = records[0];
  if (!first) return null;
  const ids: string[] = [];
  const parts: string[] = [];
  const attachments: MessageAttachmentDto[] = [];
  const attachmentSources: string[] = [];
  for (const record of records) {
    if ((record.state !== 'queued' && !(resume && record.state === 'paused')) || record.userId !== first.userId
      || (ids.length && (first.replyToAsyncQuestionId || record.replyToAsyncQuestionId))) break;
    let rawAttachments: unknown;
    try { rawAttachments = JSON.parse(record.attachmentsJson); } catch {}
    const parsed = MessageAttachmentDtoSchema.array().max(10).safeParse(rawAttachments);
    if (!parsed.success) {
      if (ids.length) break;
      throw new StorageContractError('NOT_SUPPORTED');
    }
    const content = record.content.trim();
    // Match the normal composer limits and preserve the original message boundary.
    if (ids.length && ([...parts, content].filter(Boolean).join('\n\n').length > 100_000
      || attachments.length + parsed.data.length > 10)) break;
    ids.push(record.id);
    if (content) parts.push(content);
    attachments.push(...parsed.data);
    attachmentSources.push(...parsed.data.map(() => record.id));
  }
  if (!ids.length) return null;
  const metadata = serializeMessageMetadata({
    origin: first.origin, replyToAsyncQuestionId: first.replyToAsyncQuestionId ?? undefined, attachments,
  });
  return {
    first, ids, content: parts.join('\n\n'), resume,
    metadata: metadata && attachmentSources.some(id => id !== first.id)
      ? { ...JSON.parse(metadata), followupAttachmentSources: attachmentSources }
      : metadata ? JSON.parse(metadata) : null,
  };
}
