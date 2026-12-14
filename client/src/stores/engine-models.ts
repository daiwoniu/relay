import { create } from 'zustand';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { EngineId, EngineModelCatalogDto, SessionDto } from '../generated/relay-contracts.ts';
import { getEngineModels } from '../api/engine-models.ts';

export type EngineModelsLoadStatus = 'idle' | 'loading' | 'ready' | 'stale' | 'error';
export interface EngineModelsEntry {
  status: EngineModelsLoadStatus;
  catalog?: EngineModelCatalogDto;
  error?: string;
}
export interface EngineModelDraft {
  engineId: EngineId;
  modelId: string | null;
  reasoningEffort: string | null;
  serviceTier?: string | null;
}
export interface EngineModelsState {
  byEngine: Partial<Record<EngineId, EngineModelsEntry>>;
  draftBySession: Record<string, EngineModelDraft>;
  engineByDraft: Partial<Record<string, EngineId>>;
  load(engineId: EngineId, options?: { refresh?: boolean }): Promise<EngineModelCatalogDto>;
  invalidate(engineId: EngineId): void;
  setDraft(sessionId: string, engineId: EngineId, preferences: Omit<EngineModelDraft, 'engineId'>): void;
  setDraftEngine(draftKey: string, engineId: EngineId): void;
  clearDraft(sessionId: string): void;
}

type FetchCatalog = (engineId: EngineId, refresh: boolean) => Promise<EngineModelCatalogDto>;

function stateCreator(
  set: StoreApi<EngineModelsState>['setState'],
  get: StoreApi<EngineModelsState>['getState'],
  fetchCatalog: FetchCatalog,
): EngineModelsState {
  const inFlight = new Map<EngineId, Promise<EngineModelCatalogDto>>();
  return {
    byEngine: {},
    draftBySession: {},
    engineByDraft: {},
    load: (engineId, options = {}) => {
      const currentRequest = inFlight.get(engineId);
      if (currentRequest) return currentRequest;
      const currentCatalog = get().byEngine[engineId];
      if (!options.refresh && currentCatalog?.status === 'ready' && currentCatalog.catalog) {
        return Promise.resolve(currentCatalog.catalog);
      }
      set((state) => ({
        byEngine: {
          ...state.byEngine,
          [engineId]: { ...state.byEngine[engineId], status: 'loading', error: undefined },
        },
      }));
      const fetch = async () => fetchCatalog(engineId, options.refresh === true);
      let request!: Promise<EngineModelCatalogDto>;
      request = (async () => {
        try {
          const catalog = await fetch();
          if (inFlight.get(engineId) !== request) return catalog;
          set((state) => ({
            byEngine: {
              ...state.byEngine,
              [engineId]: { status: catalog.stale ? 'stale' : 'ready', catalog },
            },
          }));
          return catalog;
        } catch (error) {
          if (inFlight.get(engineId) !== request) throw error;
          set((state) => {
            const previous = state.byEngine[engineId];
            return {
              byEngine: {
                ...state.byEngine,
                [engineId]: {
                  ...previous,
                  status: previous?.catalog ? 'stale' : 'error',
                  error: error instanceof Error ? error.message : '模型目录加载失败',
                },
              },
            };
          });
          throw error;
        } finally {
          if (inFlight.get(engineId) === request) inFlight.delete(engineId);
        }
      })();
      inFlight.set(engineId, request);
      return request;
    },
    invalidate: (engineId) => set((state) => {
      inFlight.delete(engineId);
      if (!state.byEngine[engineId]) return state;
      const byEngine = { ...state.byEngine };
      delete byEngine[engineId];
      return { byEngine };
    }),
    setDraft: (sessionId, engineId, preferences) => set((state) => ({
      draftBySession: { ...state.draftBySession, [sessionId]: { engineId, ...preferences } },
      engineByDraft: { ...state.engineByDraft, [sessionId]: engineId },
    })),
    setDraftEngine: (draftKey, engineId) => set(state => ({
      engineByDraft: { ...state.engineByDraft, [draftKey]: engineId },
    })),
    clearDraft: (sessionId) => set((state) => {
      if (!state.draftBySession[sessionId] && !state.engineByDraft[sessionId]) return state;
      const draftBySession = { ...state.draftBySession };
      const engineByDraft = { ...state.engineByDraft };
      delete draftBySession[sessionId];
      delete engineByDraft[sessionId];
      return { draftBySession, engineByDraft };
    }),
  };
}

export function mergeSessionByPreferencesRevision<T extends Pick<SessionDto, 'engine_preferences'>>(
  current: T,
  incoming: T,
): T {
  if (!incoming.engine_preferences || !current.engine_preferences) return incoming;
  return incoming.engine_preferences.revision < current.engine_preferences.revision
    ? { ...incoming, engine_preferences: current.engine_preferences }
    : incoming;
}

export function createEngineModelsStore(
  fetchCatalog: FetchCatalog = (engineId, refresh) => getEngineModels(engineId, { refresh }),
): StoreApi<EngineModelsState> {
  return createStore<EngineModelsState>((set, get) => stateCreator(set, get, fetchCatalog));
}

export const useEngineModelsStore = create<EngineModelsState>((set, get) => stateCreator(
  set,
  get,
  (engineId, refresh) => getEngineModels(engineId, { refresh }),
));
