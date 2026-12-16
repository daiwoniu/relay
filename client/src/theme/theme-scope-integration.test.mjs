import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { THEME_STYLES, THEME_STYLE_IDS } from './theme-styles.ts';
import { createDefaultThemeProfile } from './theme-model.ts';
import { applyThemeRuntime } from './theme-runtime.ts';

const main = await readFile(new URL('../main.tsx', import.meta.url), 'utf8');
const context = await readFile(new URL('./ThemeContext.tsx', import.meta.url), 'utf8');
const runtime = await readFile(new URL('./theme-runtime.ts', import.meta.url), 'utf8');
const auth = await readFile(new URL('../auth/AuthContext.tsx', import.meta.url), 'utf8');
const backdrop = await readFile(new URL('../components/theme/ThemeBackdrop.tsx', import.meta.url), 'utf8');
const index = await readFile(new URL('../../index.html', import.meta.url), 'utf8');

test('Router 在认证与主题层外并让公开分享状态可随路由更新', () => {
  assert.ok(main.indexOf('<BrowserRouter>') < main.indexOf('<ApplicationProviders />'));
  assert.match(main, /const location = useLocation\(\)/);
  assert.match(main, /skipInitialCheck=\{isPublicSharePath\(location\.pathname\)\}/);
  assert.ok(main.indexOf('<AuthProvider') < main.indexOf('<ThemeProvider>'));
});

test('登录页与认证加载沿用浏览器镜像，公开页沿用本地基础主题', () => {
  assert.match(context, /resolveThemeScope\(location\.pathname, status\)/);
  assert.match(context, /useState\(\(\) => readThemeBootstrap\(\)\)/);
  assert.match(context, /return \{ \.\.\.createDefaultThemeSettings\(basePreference\), colorStyle, textScale \}/);
  assert.match(context, /let appliedSettings = publicSettings/);
  assert.match(context, /scope === 'workspace'\) appliedSettings = userId \? previewSettings \?\? settings : browserSettings/);
  assert.match(context, /scope === 'guest'\) appliedSettings = browserSettings/);
  assert.match(context, /useLayoutEffect\([\s\S]*applyThemeRuntime/);
  assert.match(context, /writeCachedThemeSettings\(userId, remote\);\s+rememberBrowserTheme\(remote\)/);
  assert.match(context, /scope === 'guest'\) rememberBrowserTheme\(\{ \.\.\.browserSettings, basePreference: preference \}\)/);
  assert.match(context, /if \(!userId \|\| scope !== 'workspace'\) return/);
});

test('退出与认证过期保留首屏镜像', () => {
  assert.match(auth, /const becomeGuest = useCallback\([\s\S]*?setUser\(null\);[\s\S]*?setStatus\('guest'\)/);
  assert.doesNotMatch(auth, /theme-bootstrap|relay_theme/);
  assert.match(auth, /useLayoutEffect\([\s\S]*skipInitialCheck[\s\S]*'loading'/);
});

test('公开页首屏沿用本地基础主题并忽略浏览器镜像', () => {
  const script = index.match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const [pathname, scope] of [['/share/token', 'public-share'], ['/news', 'public-news'], ['/tools', 'public-tools']]) {
    const dataset = {};
    const storageReads = [];
    const document = { documentElement: { dataset }, querySelector: () => ({ setAttribute() {} }) };
    const localStorage = {
      getItem(key) {
        storageReads.push(key);
        return key === 'relay_theme' ? 'light' : null;
      },
    };
    runInNewContext(script, { window: { location: { pathname } }, document, localStorage });
    assert.deepEqual(storageReads, ['relay_theme']);
    assert.deepEqual(dataset, { theme: 'light', themePreference: 'light', colorStyle: 'neutral', textScale: 'standard', themeScope: scope });
  }
});

test('首屏浏览器栏颜色与运行时保持相同的明暗及色彩风格映射', () => {
  const script = index.match(/<script>([\s\S]*?)<\/script>/)[1];
  const original = globalThis.document;
  try {
    for (const colorStyle of THEME_STYLE_IDS) for (const mode of ['light', 'dark']) {
      const root = { dataset: {}, style: { setProperty() {}, removeProperty() {} } };
      const document = { documentElement: root, querySelector: () => ({ setAttribute(_, value) { root.chrome = value; } }) };
      const mirror = { version: 2, basePreference: mode, colorStyle, textScale: 'standard' };
      const localStorage = { getItem: key => key === 'relay_theme_bootstrap_v2' ? JSON.stringify(mirror) : null };
      runInNewContext(script, { window: { location: { pathname: '/' } }, document, localStorage });
      assert.equal(root.dataset.colorStyle, colorStyle);
      assert.equal(root.chrome, THEME_STYLES[colorStyle][mode]);
      const initial = root.chrome;
      globalThis.document = document;
      root.chrome = null;
      applyThemeRuntime(mode, createDefaultThemeProfile(), colorStyle);
      assert.equal(root.chrome, initial);
    }
  } finally {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  }
});

test('运行时先清理旧作用域且迟到的背景图片不能覆盖新请求', () => {
  assert.match(runtime, /clearThemeRuntime\(root\);[\s\S]*root\.dataset\.theme = effectiveTheme/);
  assert.match(runtime, /delete root\.dataset\.themeScope/);
  assert.match(backdrop, /loadedUrl === requestedUrl/);
});
