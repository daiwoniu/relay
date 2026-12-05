import type { KeywordPlatform } from './keyword-platforms.js';
import type { SnapshotDraft } from '../snapshot/types.js';

export type NewsSourceKind = 'rss_atom' | 'github_releases' | 'hacker_news' | `${KeywordPlatform}_search`;

export interface NewsSource {
  id: string;
  name: string;
  kind: NewsSourceKind;
  url: string;
  allowedHosts: string[];
  enabled: boolean;
  manualOnly?: boolean;
  keywords?: string[];
  collectorAccountIds?: string[];
  intervalMinutes: number;
  categoryId: string;
  region?: 'cn' | 'global';
  disabledReason?: string;
}

export interface SourceCandidate {
  sourceId: string;
  rawUrl: string;
  baseUrl: string;
  title: string;
  description: string | null;
  rawPublishedAt: string | number | null;
  originalPublisher?: string | null;
  snapshot?: SnapshotDraft;
}

export interface SourceFetchResult {
  status: 'ok' | 'not_modified' | 'rate_limited' | 'deferred' | 'failed';
  candidates: SourceCandidate[];
  etag: string | null;
  lastModified: string | null;
  retryAfterMs?: number;
  partial?: boolean;
  error?: string;
}
