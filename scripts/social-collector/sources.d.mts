import type { CollectorTab } from './edge.mjs';
import type { SnapshotDraft } from '../../server/src/news/snapshot/types.js';

interface SearchItem {
  title: string | null;
  description?: string | null;
  snapshot?: SnapshotDraft;
  author: string | null;
  url: string;
  publishedAt?: string | null;
  publishedLabel?: string | null;
}

interface SearchResult {
  items: SearchItem[];
  incomplete?: boolean;
  warning?: string;
  interruptionStatus?: string;
}

export function collectXiaohongshu(tab: CollectorTab, keyword: string, scrolls: number, signal?: AbortSignal, detailLimit?: number): Promise<SearchResult>;
export function collectKuaishou(tab: CollectorTab, keyword: string, signal?: AbortSignal): Promise<SearchResult>;
export function collectDouyin(tab: CollectorTab, keyword: string, signal?: AbortSignal): Promise<SearchResult>;
