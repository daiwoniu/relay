export class CollectionError extends Error {
  readonly status: string;
  constructor(status: string, message: string);
}

export interface CollectorTab {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  evaluate<T>(operation: () => T): Promise<T>;
}

interface CollectorBrowser {
  withTab<T>(run: (tab: CollectorTab) => Promise<T>): Promise<T>;
}

export function withEdge<T>(options: { edgePath: string; profile: string; signal?: AbortSignal }, run: (browser: CollectorBrowser) => Promise<T>): Promise<T>;
