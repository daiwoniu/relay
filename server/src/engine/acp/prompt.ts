import type { JsonRpcCore } from '../json-rpc/core.js';

export interface AcpPromptLifecycle {
  started: boolean;
  cancelRequested: boolean;
  cancelled?: boolean;
  promise: Promise<void>;
}

export function ownsAcpInteraction(prompt: AcpPromptLifecycle | null, sessionId: string | null, incoming: unknown) {
  return !!sessionId && incoming === sessionId && !!prompt?.started && !prompt.cancelRequested;
}

export async function cancelAcpPrompt(
  prompt: AcpPromptLifecycle | null,
  sessionId: string | null,
  rpc: JsonRpcCore,
  timeoutMs: number,
  terminate: () => void,
  engine: string,
): Promise<void | 'terminal'> {
  if (!prompt) return 'terminal';
  prompt.cancelRequested = true;
  if (!prompt.started) {
    await prompt.promise;
    return;
  }
  rpc.notify('session/cancel', { sessionId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const settled = await Promise.race([
      prompt.promise.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!settled) terminate();
    if (!settled || prompt.cancelled === undefined) {
      throw new Error(`${engine.toUpperCase()}_CANCEL_UNCONFIRMED`);
    }
    if (!prompt.cancelled) return 'terminal';
  } finally {
    if (timer) clearTimeout(timer);
  }
}
