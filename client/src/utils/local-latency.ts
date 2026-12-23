type BrowserStage = 'shell-commit' | 'message-page' | 'message-list-commit' | 'send-preparation' | 'send-settlement';

/** Keep only the latest sample per stage in the local browser Performance panel. */
export function measureBrowserStage(stage: BrowserStage, start: number): void {
  try {
    const name = `relay:${stage}`;
    performance.clearMeasures(name);
    performance.measure(name, { start, end: performance.now() });
  } catch { /* User Timing is optional. */ }
}
