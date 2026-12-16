import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import type { AccountThemeSettingsDto, ThemePreference } from '../generated/relay-contracts';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../api/client';
import { getThemeSettings, saveThemeSettings as saveThemeSettingsRequest } from '../api/theme-settings';
import { createDefaultThemeSettings, getThemeDevice, getThemeProfile, nextThemePreference, readCachedThemeSettings, resolveEffectiveTheme, writeCachedThemeSettings, type EffectiveTheme, type ThemeDevice } from './theme-model';
import { applyThemeRuntime } from './theme-runtime';
import { subscribeThemeSettingsUpdates, watchThemeRefresh } from './theme-sync';
import { createThemeBootstrap, readThemeBootstrap, writeThemeBootstrap } from './theme-bootstrap';
import { resolveThemeScope, type ThemeScope } from './theme-scope';

const LOCAL_THEME_KEY = 'relay_theme';

function getLocalPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(LOCAL_THEME_KEY);
    return stored === 'light' || stored === 'dark' || stored === 'system' ? stored : 'system';
  } catch { return 'system'; }
}

interface ThemeContextValue {
  preference: ThemePreference;
  effectiveTheme: EffectiveTheme;
  settings: AccountThemeSettingsDto;
  appliedSettings: AccountThemeSettingsDto;
  device: ThemeDevice;
  loading: boolean;
  saving: boolean;
  error: string;
  setPreference(preference: ThemePreference): void;
  cycleTheme(): void;
  preview(settings: AccountThemeSettingsDto | null): void;
  save(settings: AccountThemeSettingsDto): Promise<AccountThemeSettingsDto>;
  applyRemoteSettings(settings: AccountThemeSettingsDto): void;
  scope: ThemeScope;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const { user, status } = useAuth();
  const location = useLocation();
  const userId = user?.id ?? null;
  const scope = resolveThemeScope(location.pathname, status);
  const loadRequestRef = useRef(0);
  const latestRevision = useRef(0);
  const [localPreference, setLocalPreference] = useState(getLocalPreference);
  const [browserTheme, setBrowserTheme] = useState(() => readThemeBootstrap());
  const browserSettings = useMemo(() => {
    if (!browserTheme) return createDefaultThemeSettings(localPreference);
    const { basePreference, colorStyle, textScale } = browserTheme;
    return { ...createDefaultThemeSettings(basePreference), colorStyle, textScale };
  }, [browserTheme, localPreference]);
  const [settings, setSettings] = useState(browserSettings);
  const [previewSettings, setPreviewSettings] = useState<AccountThemeSettingsDto | null>(null);
  const [device, setDevice] = useState<ThemeDevice>(() => getThemeDevice(window.innerWidth));
  const [systemDark, setSystemDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const publicSettings = useMemo(() => createDefaultThemeSettings(localPreference), [localPreference]);
  let appliedSettings = publicSettings;
  if (scope === 'workspace') appliedSettings = userId ? previewSettings ?? settings : browserSettings;
  if (scope === 'guest') appliedSettings = browserSettings;
  const effectiveTheme = resolveEffectiveTheme(appliedSettings.basePreference, systemDark);
  const activeProfile = getThemeProfile(appliedSettings, device);

  const rememberBrowserTheme = useCallback((next: AccountThemeSettingsDto) => {
    setBrowserTheme(createThemeBootstrap(next));
    writeThemeBootstrap(next);
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemTheme = () => setSystemDark(media.matches);
    const onResize = () => setDevice(getThemeDevice(window.innerWidth));
    media.addEventListener('change', onSystemTheme);
    window.addEventListener('resize', onResize);
    return () => { media.removeEventListener('change', onSystemTheme); window.removeEventListener('resize', onResize); };
  }, []);

  useLayoutEffect(() => {
    applyThemeRuntime(effectiveTheme, activeProfile, appliedSettings.colorStyle, appliedSettings.textScale, scope);
    document.documentElement.dataset.themePreference = appliedSettings.basePreference;
  }, [activeProfile, appliedSettings.basePreference, appliedSettings.colorStyle, appliedSettings.textScale, effectiveTheme, scope]);

  useLayoutEffect(() => {
    const requestId = ++loadRequestRef.current;
    setPreviewSettings(null);
    setError('');
    if (status === 'loading' || status === 'error') {
      setLoading(false);
      return;
    }
    if (scope !== 'workspace' || !userId) {
      setLoading(false);
      return;
    }
    const cached = readCachedThemeSettings(userId);
    latestRevision.current = 0;
    setSettings(cached ?? createDefaultThemeSettings(getLocalPreference()));
    const controller = new AbortController();
    setLoading(true);
    getThemeSettings(controller.signal)
      .then(({ settings: remote }) => {
        if (requestId !== loadRequestRef.current || remote.updatedAt < latestRevision.current) return;
        latestRevision.current = remote.updatedAt;
        setSettings(remote);
        writeCachedThemeSettings(userId, remote);
        rememberBrowserTheme(remote);
      })
      .catch((reason) => {
        if (requestId === loadRequestRef.current && reason?.name !== 'AbortError') {
          setError(reason instanceof Error ? reason.message : '读取主题设置失败');
        }
      })
      .finally(() => {
        if (requestId === loadRequestRef.current) setLoading(false);
      });
    return () => controller.abort();
  }, [rememberBrowserTheme, scope, status, userId]);

  const setPreference = useCallback((preference: ThemePreference) => {
    if (scope === 'workspace' && userId) {
      setPreviewSettings((current) => ({ ...(current ?? settings), basePreference: preference }));
      return;
    }
    try { localStorage.setItem(LOCAL_THEME_KEY, preference); } catch {}
    setLocalPreference(preference);
    if (scope === 'guest') rememberBrowserTheme({ ...browserSettings, basePreference: preference });
  }, [browserSettings, rememberBrowserTheme, scope, settings, userId]);

  const cycleTheme = useCallback(() => setPreference(nextThemePreference(appliedSettings.basePreference)), [appliedSettings.basePreference, setPreference]);
  const applyRemoteSettings = useCallback((remote: AccountThemeSettingsDto) => {
    if (!userId || scope !== 'workspace' || remote.updatedAt < latestRevision.current) return;
    latestRevision.current = remote.updatedAt;
    setSettings(remote);
    setPreviewSettings(null);
    setError('');
    writeCachedThemeSettings(userId, remote);
    rememberBrowserTheme(remote);
  }, [rememberBrowserTheme, scope, userId]);
  useLayoutEffect(() => {
    if (status !== 'authenticated' || scope !== 'workspace' || !userId) return;
    return subscribeThemeSettingsUpdates(applyRemoteSettings);
  }, [applyRemoteSettings, scope, status, userId]);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!userId || scope !== 'workspace' || status !== 'authenticated') return;
    const requestId = loadRequestRef.current;
    const { settings: remote } = await getThemeSettings(signal);
    if (signal?.aborted || requestId !== loadRequestRef.current || remote.updatedAt <= latestRevision.current) return;
    applyRemoteSettings(remote);
  }, [applyRemoteSettings, scope, status, userId]);

  useEffect(() => {
    if (status !== 'authenticated' || scope !== 'workspace' || !userId) return;
    const controller = new AbortController();
    let running = false, queued = false;
    const sync = () => {
      if (running) { queued = true; return; }
      running = true;
      void refresh(controller.signal).catch(() => {
        // 临时离线保留本地配置和编辑内容，下一次恢复时再同步。
      }).finally(() => {
        running = false;
        if (queued && !controller.signal.aborted && !document.hidden) {
          queued = false;
          sync();
        }
      });
    };
    const stop = watchThemeRefresh(sync, location.pathname !== '/');
    return () => { stop(); controller.abort(); };
  }, [scope, status, userId, location.pathname, refresh]);
  const save = useCallback(async (draft: AccountThemeSettingsDto) => {
    if (!userId || scope !== 'workspace') return draft;
    const requestId = loadRequestRef.current;
    setSaving(true);
    setError('');
    try {
      const response = await saveThemeSettingsRequest(draft);
      if (requestId === loadRequestRef.current) applyRemoteSettings(response.settings);
      return response.settings;
    } catch (reason) {
      if (requestId !== loadRequestRef.current) throw reason;
      if (reason instanceof ApiError && reason.status === 409) {
        await refresh().catch(() => { /* 下次保存仍会重新校验版本。 */ });
        throw new Error('设置冲突，未覆盖服务器上的内容。请检查最新设置和背景资源。');
      }
      setPreviewSettings(null);
      setError(reason instanceof Error ? reason.message : '保存主题设置失败');
      throw reason;
    } finally { setSaving(false); }
  }, [applyRemoteSettings, refresh, scope, userId]);

  const value = useMemo<ThemeContextValue>(() => ({ preference: appliedSettings.basePreference, effectiveTheme, settings, appliedSettings, device, loading, saving, error, setPreference, cycleTheme, preview: setPreviewSettings, save, applyRemoteSettings, scope }), [appliedSettings, applyRemoteSettings, cycleTheme, device, effectiveTheme, error, loading, save, saving, scope, setPreference, settings]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useThemeContext(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error('useTheme 必须在 ThemeProvider 内使用');
  return value;
}
