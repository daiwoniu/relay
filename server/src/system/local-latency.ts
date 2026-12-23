const SLOW_MS = 150;
const WINDOW_MS = 10_000;
const MAX_PER_WINDOW = 12;
const BASELINE_INTERVAL_MS = 60_000;
const BASELINE_OPERATIONS = new Set([
  'send.admission', 'session.subscribe', 'session.messagePage',
  'storage.turn.enqueue', 'storage.prepareMessageRead', 'storage.readSessionSync',
]);
const baselineAt = new Map<string, number>();
let windowStarted = 0;
const logged = { slow: 0, failure: 0 };

/** Local diagnostics only. Callers supply fixed operation names, numeric timings and controlled codes. */
export function reportLocalLatency(
  operation: string,
  started: number,
  stages: Readonly<Record<string, number | undefined>> = {},
  failure?: string,
): void {
  const now = performance.now();
  const durationMs = Math.round(now - started);
  if (process.env.NODE_TEST_CONTEXT) return;
  const sample = failure ? 'failure' : durationMs >= SLOW_MS ? 'slow' : 'baseline';
  if (sample === 'baseline') {
    if (!BASELINE_OPERATIONS.has(operation) && !operation.startsWith('engine.models.')) return;
    if (now - (baselineAt.get(operation) ?? -Infinity) < BASELINE_INTERVAL_MS) return;
    baselineAt.set(operation, now);
  } else {
    if (now - windowStarted >= WINDOW_MS) {
      windowStarted = now;
      logged.slow = 0;
      logged.failure = 0;
    }
    if (logged[sample] >= MAX_PER_WINDOW) return;
    logged[sample]++;
  }
  const timings = Object.fromEntries(Object.entries(stages)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] >= 0)
    .map(([stage, duration]) => [stage, Math.round(duration)]));
  try {
    console.log(`[Relay:Latency] ${JSON.stringify({ operation, sample, durationMs, ...timings, ...(failure ? { failure } : {}) })}`);
  } catch { /* Diagnostics never affect the operation. */ }
}
