import { z } from 'zod';
import { codexRequestConsumptionSchema } from '../engine/token-consumption.js';

export const CODEX_HISTORY_MAX_REQUESTS = 150_000;
export const CODEX_HISTORY_PAGE_SIZE = 256;
export const CODEX_HISTORY_MAX_PAGES = Math.ceil(CODEX_HISTORY_MAX_REQUESTS / CODEX_HISTORY_PAGE_SIZE);

const timestamp = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const codexHistoryRequestSchema = z.object({
  threadId: z.string().min(1).max(256), observedAt: timestamp,
  usage: codexRequestConsumptionSchema,
  model: z.string().min(1).max(200).nullable(), effort: z.string().min(1).max(64).nullable(),
}).strict();

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(256);
export const tokenHistoryEngineSchema = z.enum(['codex', 'opencode', 'codebuddy']);
export const openCodeHistoryRequestSchema = z.object({
  engine: z.literal('opencode'), sessionId: id, stepId: id, turnId: id, observedAt: timestamp,
  model: z.string().min(1).max(200).nullable(), provider: z.string().min(1).max(120).nullable(),
  input: counter, cacheRead: counter, cacheWrite: counter, output: counter, reasoning: counter,
}).strict();
export const MAX_OPENCODE_TURN_STEPS = 256;
export const openCodeTurnStepsSchema = openCodeHistoryRequestSchema.array().min(1).max(MAX_OPENCODE_TURN_STEPS);
export const codeBuddyHistoryRequestSchema = z.object({
  engine: z.literal('codebuddy'), sessionId: id, turnId: id, step: counter, observedAt: timestamp,
  model: z.string().min(1).max(200).nullable(),
  input: counter, output: counter, total: counter, cacheRead: counter.nullable(), reasoning: counter.nullable(),
}).strict();
const historyRequestSchema = z.union([codexHistoryRequestSchema, openCodeHistoryRequestSchema, codeBuddyHistoryRequestSchema]);

export const stageCodexHistorySchema = z.object({
  jobId: z.string().uuid(), index: z.number().int().nonnegative().lt(CODEX_HISTORY_MAX_PAGES),
  requests: z.array(historyRequestSchema).min(1).max(CODEX_HISTORY_PAGE_SIZE),
}).strict();

export const commitCodexHistorySchema = z.object({
  jobId: z.string().uuid(), pageCount: z.number().int().positive().max(CODEX_HISTORY_MAX_PAGES),
  requestCount: z.number().int().positive().max(CODEX_HISTORY_MAX_REQUESTS), engine: tokenHistoryEngineSchema.optional(),
}).strict();

export type CodexHistoryRequest = z.infer<typeof codexHistoryRequestSchema>;
export type OpenCodeHistoryRequest = z.infer<typeof openCodeHistoryRequestSchema>;
export function normalizeOpenCodeStep(item: OpenCodeHistoryRequest) {
  const input = item.input + item.cacheRead + item.cacheWrite;
  const output = item.output + item.reasoning;
  return { ...item, input, output, total: input + output };
}
export type CodeBuddyHistoryRequest = z.infer<typeof codeBuddyHistoryRequestSchema>;
export type TokenHistoryEngine = z.infer<typeof tokenHistoryEngineSchema>;
export type CodexHistoryStage = z.infer<typeof stageCodexHistorySchema>;
export type CodexHistoryCommit = z.infer<typeof commitCodexHistorySchema>;
