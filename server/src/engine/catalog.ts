import type { EngineCapabilities } from './adapter.js';
import { ENGINE_DEFINITIONS } from './definition.js';
import type { EngineId } from './types.js';

export interface EngineDescriptor {
  id: EngineId;
  label: string;
  capabilities: EngineCapabilities;
}

export const ENGINE_CATALOG = {
  ...Object.fromEntries(Object.values(ENGINE_DEFINITIONS).map(({ id, label, capabilities }) => [id, { id, label, capabilities }])),
  // Keep the label for stored sessions after the runtime integration was removed.
  gemini: {
    id: 'gemini', label: 'Gemini',
    capabilities: {
      conversations: false, streaming: false, processItems: false, cancellation: false,
      interactions: false, tokenUsage: false, archive: false,
    },
  },
} as Record<EngineId, EngineDescriptor>;
