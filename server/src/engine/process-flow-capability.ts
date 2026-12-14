import type { EngineId } from './types.js';

export function supportsProcessFlow(engine: EngineId | null | undefined): boolean {
  return engine === 'codex' || engine === 'doubao' || engine === 'codebuddy'
    || engine === 'opencode' || engine === 'zcode';
}
