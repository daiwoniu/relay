export type SnapshotMediaKind = 'image' | 'video';
type SnapshotTextBlock = { kind: 'paragraph' | 'heading' | 'quote'; text: string };
export type SnapshotDraftBlock = SnapshotTextBlock | { kind: 'media'; url: string };
export type SnapshotBlock = SnapshotTextBlock | { kind: 'media'; key: string };

export interface SnapshotDraft {
  body: string;
  partial: boolean;
  videoExpected?: boolean;
  media?: Array<{ url: string; kind: SnapshotMediaKind }>;
  blocks?: SnapshotDraftBlock[];
}

export interface SnapshotAsset {
  key: string;
  kind: SnapshotMediaKind;
  contentType: string;
  size: number;
}

export interface NewsSnapshot {
  id: string;
  title: string;
  url: string;
  description: string | null;
  capturedAt: number;
  attemptedAt?: number;
  body: string;
  partial: boolean;
  assets: SnapshotAsset[];
  blocks?: SnapshotBlock[];
  bodyComplete?: boolean;
  layoutAttempted?: boolean;
  videoExpected?: boolean;
  issues?: SnapshotIssueCode[];
}

export type SnapshotIssueCode = 'original_unavailable' | 'original_restricted' | 'no_body' | 'budget_exhausted'
  | 'video_not_found' | 'media_unavailable' | 'media_restricted' | 'media_too_large' | 'media_unsupported' | 'media_capacity' | 'media_count_limit';

const retryableIssues: ReadonlySet<SnapshotIssueCode> = new Set([
  'original_unavailable', 'media_unavailable', 'budget_exhausted', 'media_capacity',
]);

export function snapshotNeedsLayout(snapshot: NewsSnapshot): boolean {
  return Boolean(snapshot.body && !snapshot.blocks?.length);
}

export function snapshotRetryIsDue(snapshot: NewsSnapshot, now: number, draft?: SnapshotDraft, upgradeLayout = false): boolean {
  const missingLayout = upgradeLayout && snapshotNeedsLayout(snapshot);
  if (missingLayout && !snapshot.layoutAttempted) return true;
  if (snapshot.attemptedAt !== undefined && now - snapshot.attemptedAt < 86_400_000) return false;
  if (missingLayout && snapshot.issues?.some((issue) => retryableIssues.has(issue))) return true;
  if (!snapshot.partial) return false;
  if (draft && (draft.body.length > snapshot.body.length
    || (snapshot.issues?.includes('video_not_found') && draft.media?.some(({ kind }) => kind === 'video'))
    || (!snapshot.assets.length && snapshot.issues?.every((issue) => issue === 'no_body' || issue === 'video_not_found')
      && draft.media?.length))) return true;
  return !snapshot.issues?.length || snapshot.issues.some((issue) => retryableIssues.has(issue));
}
