import { isThemeColorStyle } from './theme-styles.ts';
import type { AccountThemeSettingsDto, ThemePreference } from '../generated/relay-contracts';

export const THEME_BOOTSTRAP_KEY = 'relay_theme_bootstrap_v2';

export interface ThemeBootstrapV2 {
  version: 2;
  basePreference: ThemePreference;
  colorStyle: AccountThemeSettingsDto['colorStyle'];
  textScale: AccountThemeSettingsDto['textScale'];
}

function isThemeBootstrap(value: unknown): value is ThemeBootstrapV2 {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).length === 4
    && record.version === 2
    && (record.basePreference === 'light' || record.basePreference === 'dark' || record.basePreference === 'system')
    && isThemeColorStyle(record.colorStyle)
    && (record.textScale === 'compact' || record.textScale === 'standard' || record.textScale === 'large');
}

export function createThemeBootstrap(
  settings: Pick<AccountThemeSettingsDto, 'basePreference' | 'colorStyle' | 'textScale'>,
): ThemeBootstrapV2 {
  return {
    version: 2,
    basePreference: settings.basePreference,
    colorStyle: settings.colorStyle,
    textScale: settings.textScale,
  };
}

export function readThemeBootstrap(storage?: Pick<Storage, 'getItem'>): ThemeBootstrapV2 | null {
  try {
    const value: unknown = JSON.parse((storage ?? localStorage).getItem(THEME_BOOTSTRAP_KEY) || 'null');
    return isThemeBootstrap(value) ? value : null;
  } catch { return null; }
}

export function writeThemeBootstrap(
  settings: Pick<AccountThemeSettingsDto, 'basePreference' | 'colorStyle' | 'textScale'>,
  storage?: Pick<Storage, 'setItem'>,
): void {
  try { (storage ?? localStorage).setItem(THEME_BOOTSTRAP_KEY, JSON.stringify(createThemeBootstrap(settings))); } catch {}
}
