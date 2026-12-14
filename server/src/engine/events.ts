import type { EngineEvent } from './adapter.js';
import type { EngineId } from './types.js';

export type EngineEventSource =
  | 'local'
  | 'realtime'
  | 'request_response'
  | 'history'
  | 'recovery'
  | 'process_exit';

export interface EngineEventMeta {
  observedAt: number;
  source: EngineEventSource;
  sequence: number;
  eventId?: string;
  externalSessionId?: string;
  externalTurnId?: string;
}

export interface EngineEventEnvelope {
  engineId: EngineId;
  meta: EngineEventMeta;
  payload: EngineEvent;
}

/** Only an explicit retry may replace the live provider turn before its terminal event. */
export function matchesLiveTurn(event: EngineEventEnvelope, current?: string): boolean {
  const { payload, meta } = event;
  if (meta.source === 'history' || meta.source === 'recovery') return false;
  const id = 'turnId' in payload ? payload.turnId : undefined;
  if (id && meta.externalTurnId && id !== meta.externalTurnId) return false;
  if (payload.type === 'turn_start') {
    return payload.turnId === current || payload.retryOfTurnId === current;
  }
  const observed = id || meta.externalTurnId;
  return !observed || observed === current;
}

export function createEngineEventEmitter(input: {
  engineId: EngineId;
  emit(envelope: EngineEventEnvelope): void;
  now?: () => number;
}) {
  let sequence = 0;
  const now = input.now ?? Date.now;
  return (payload: EngineEvent, meta: Omit<EngineEventMeta, 'observedAt' | 'sequence'> & {
    observedAt?: number;
  }): void => {
    input.emit({
      engineId: input.engineId,
      meta: {
        observedAt: meta.observedAt ?? now(),
        source: meta.source,
        sequence: ++sequence,
        ...(meta.eventId ? { eventId: meta.eventId } : {}),
        ...(meta.externalSessionId ? { externalSessionId: meta.externalSessionId } : {}),
        ...(meta.externalTurnId ? { externalTurnId: meta.externalTurnId } : {}),
      },
      payload,
    });
  };
}
