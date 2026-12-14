import type { AccountThemeSettingsDto } from '../generated/relay-contracts';

type ColorStyle = AccountThemeSettingsDto['colorStyle'];

export const THEME_STYLES = {
  neutral: { label: '中性', description: '灰白 · 简洁', light: '#ffffff', dark: '#181818' },
  aurora: { label: '极光', description: '蓝紫 · 灵动', light: '#f7f8ff', dark: '#12131d' },
  tide: { label: '潮汐', description: '海蓝 · 清透', light: '#f4f9fd', dark: '#0d1926' },
  pine: { label: '松间', description: '松绿 · 沉静', light: '#f5f9f5', dark: '#101d19' },
  paper: { label: '书卷', description: '暖砂 · 柔和', light: '#fcf8ef', dark: '#211c17' },
  sakura: { label: '暮樱', description: '莓紫 · 温润', light: '#fcf6fa', dark: '#211620' },
} satisfies Record<ColorStyle, { label: string; description: string; light: string; dark: string }>;

export const THEME_STYLE_IDS = Object.keys(THEME_STYLES) as ColorStyle[];

export function isThemeColorStyle(value: unknown): value is ColorStyle {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(THEME_STYLES, value);
}
