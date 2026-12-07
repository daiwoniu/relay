import { create } from 'zustand';
import { getProjectConversationDefaults, setProjectConversationDefault } from '../api/auth';
import type { ProjectConversationDefaultDto, ProjectConversationPreferencesDto } from '../generated/relay-contracts';

interface State {
  userId: string | null;
  defaults: ProjectConversationDefaultDto[] | null;
  error: string;
  loading: boolean;
  saving: boolean;
  configure: (userId: string | null) => void;
  load: () => Promise<void>;
  save: (projectId: string, preferences: ProjectConversationPreferencesDto | null) => Promise<void>;
}

let generation = 0;
let refreshPending = false;
export const useProjectConversationDefaults = create<State>((set, get) => ({
  userId: null, defaults: null, error: '', loading: false, saving: false,
  configure(userId) {
    if (get().userId === userId) return;
    generation++;
    refreshPending = false;
    set({ userId, defaults: null, error: '', loading: false, saving: false });
  },
  async load() {
    const { userId, loading, saving } = get();
    if (!userId) return;
    if (loading || saving) {
      refreshPending = true;
      return;
    }
    refreshPending = false;
    const currentGeneration = generation;
    set({ loading: true });
    try {
      const defaults = await getProjectConversationDefaults();
      if (generation === currentGeneration) set({ defaults, error: '' });
    } catch (error) {
      if (generation === currentGeneration) set({ error: error instanceof Error ? error.message : '读取项目默认设置失败' });
    } finally {
      if (generation === currentGeneration) {
        set({ loading: false });
        if (refreshPending) void get().load();
      }
    }
  },
  async save(projectId, preferences) {
    const { userId, defaults, loading, saving } = get();
    if (!userId || !defaults || loading || saving) throw new Error('项目默认设置正在同步，请稍后重试');
    const currentGeneration = generation;
    set({ saving: true });
    try {
      const updated = await setProjectConversationDefault(projectId, preferences);
      if (generation === currentGeneration) set({ defaults: updated, error: '' });
    } finally {
      if (generation === currentGeneration) {
        set({ saving: false });
        if (refreshPending) void get().load();
      }
    }
  },
}));
