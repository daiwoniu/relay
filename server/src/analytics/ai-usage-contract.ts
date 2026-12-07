import type { EngineId } from '../contracts/dto.js';

export type AiUsageDays = 7 | 30;
export const AI_USAGE_ENGINES = ['codex', 'codebuddy', 'opencode', 'zcode'] satisfies readonly EngineId[];

export interface AiUsageRow {
  day: string;
  projectId: string;
  project: string;
  engine: EngineId;
  model: string | null;
  input: number;
  output: number;
  total: number;
  cacheRead: number;
  cacheCoveredInput: number;
}

export interface AiUsageReport {
  days: string[];
  rows: AiUsageRow[];
}
