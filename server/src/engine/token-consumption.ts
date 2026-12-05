import { z } from 'zod';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const turnId = z.string().min(1).max(256);

const counters = z.object({
  inputTokens: count,
  outputTokens: count,
  totalTokens: count.positive(),
  cachedInputTokens: count.optional(),
  reasoningOutputTokens: count.optional(),
  cacheWriteInputTokens: count.optional(),
});

export const codexRequestConsumptionSchema = counters.extend({ source: z.literal('codex_request'), turnId, threadTotal: count.positive() }).strict();

export const tokenConsumptionSchema = z.discriminatedUnion('source', [
  codexRequestConsumptionSchema,
  counters.extend({ source: z.literal('zcode_turn'), turnId, providerIdentity: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
]);

export type TokenConsumption = z.infer<typeof tokenConsumptionSchema>;

export const tokenConsumptionObservationSchema = z.object({
  usage: tokenConsumptionSchema,
  observedAt: count.positive(),
  model: z.string().min(1).max(200).optional(),
  provider: z.string().min(1).max(120).optional(),
  reasoningEffort: z.string().min(1).max(64).optional(),
  requestedModel: z.string().min(1).max(200).optional(),
  requestedReasoningEffort: z.string().min(1).max(64).optional(),
  requestedServiceTier: z.string().min(1).max(64).optional(),
}).strict();

export type TokenConsumptionObservation = z.infer<typeof tokenConsumptionObservationSchema>;

export function readTokenConsumption(value: unknown): TokenConsumption | undefined {
  const parsed = tokenConsumptionSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
