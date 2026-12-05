import type { EngineId } from '../contracts/dto.js';

export type AiUsageDays = 7 | 30;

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
