import assert from 'node:assert/strict';
import test from 'node:test';
import { readStyleSource } from './style-source.test-helper.mjs';
import { THEME_STYLES, THEME_STYLE_IDS } from '../theme/theme-styles.ts';

const css = readStyleSource();

function selectorBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return css.match(new RegExp(`${escaped}\\s*\\{([^}]+)\\}`))?.[1] ?? '';
}

function tokenHex(body, token) {
  return body.match(new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1] ?? '';
}

function paletteHex(body, name) {
  const channels = body.match(new RegExp('--style-' + name + ':\\s*(\\d+ \\d+ \\d+);'))?.[1];
  assert.ok(channels, name);
  return '#' + channels.split(' ').map(value => Number(value).toString(16).padStart(2, '0')).join('');
}

const styles = THEME_STYLE_IDS.filter(style => style !== 'neutral');
const modes = [':root', ":root[data-theme='dark']"];
const selectors = modes.flatMap(mode => [mode, ...styles.map(style => mode + "[data-color-style='" + style + "']")]);

test('六种风格区分侧栏和选中效果，保留自定义背景及键盘焦点', () => {
  const all = [':root', ...styles.map(style => ":root[data-color-style='" + style + "']")];
  const skins = all.map(selector => {
    const body = css.split(selector + ' {').slice(1).map(part => part.split('}')[0])
      .find(rule => rule.includes('--skin-sidebar:'));
    assert.ok(body, selector);
    assert.match(body, /--skin-bubble-border:/);
    assert.match(body, /--skin-bubble-shadow:/);
    return body.match(/--skin-selection: (.+);/)[1];
  });
  assert.equal(new Set(skins).size, all.length);
  assert.match(css, /:root:not\(\[data-theme-background='true'\]\) \.theme-workspace-sidebar/);
  assert.match(css, /:root\[data-color-style='tide'\]\s*\{[^}]*--theme-session-selection: none;/);
  assert.match(selectorBody('.sidebar-session-row--active::before'), /var\(--theme-session-marker-width/);
  assert.match(selectorBody('.sidebar-session-row--active:not(:focus-within)'), /var\(--theme-session-selection,/);
  assert.match(css, /:not\(:focus-within\)\s*\{\s*box-shadow: var\(--skin-selection\)/);
});

test('六套配色下选中导航的说明文字对比度至少为 4.5', () => {
  const rule = selectorBody('.settings-navigation__item.is-active .settings-navigation__description');
  const weight = Number(rule.match(/color-mix\(in srgb, var\(--color-text-secondary\) (\d+)%, var\(--color-text\)\)/)?.[1]) / 100;
  for (const selector of selectors) {
    const base = selectorBody(selector.includes("data-theme='dark'") ? modes[1] : modes[0]);
    const color = name => tokenHex(selectorBody(selector), name) || tokenHex(base, name);
    const text = '#' + [1, 3, 5].map(i => {
      const channel = name => parseInt(color(name).slice(i, i + 2), 16);
      return Math.round(channel('--color-text-secondary') * weight + channel('--color-text') * (1 - weight))
        .toString(16).padStart(2, '0');
    }).join('');
    assert.ok(contrastRatio(text, color('--color-sidebar-active')) >= 4.5, selector);
  }
});

test('新增配色的首屏背景与界面一致，正文、侧栏及气泡保持可读', () => {
  for (const style of styles.filter(style => style !== 'aurora')) for (const mode of modes) {
    const body = selectorBody(mode + "[data-color-style='" + style + "']");
    const page = paletteHex(body, 'page');
    assert.equal(page, THEME_STYLES[style][mode === ':root' ? 'light' : 'dark']);
    for (const bg of [page, paletteHex(body, 'surface'), paletteHex(body, 'bubble'),
      paletteHex(body, 'process'), tokenHex(body, '--color-sidebar-active')]) {
      assert.ok(contrastRatio(tokenHex(body, '--color-text'), bg) >= 4.5, style);
    }
    assert.ok(contrastRatio(tokenHex(body, '--color-text-secondary'), paletteHex(body, 'secondary')) >= 4.5, style);
  }
});

function contrastRatio(foreground, background) {
  const luminance = (hex) => {
    const channels = hex.slice(1).match(/../g).map((value) => parseInt(value, 16) / 255).map((value) => (
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    ));
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

test('所有明暗主题下，概览展开底色与标题文字、流程分类色保持对比度', () => {
  assert.match(selectorBody('.process-flow--category .flow-branch__name'), /color: var\(--color-text\)/);
  const heading = selectorBody('.process-flow--category .flow-branch__heading[aria-expanded="true"]');
  const tint = Number(heading.match(/background: color-mix\(in srgb, var\(--flow-type\) (\d+)%, var\(--color-surface\)\)/)?.[1]) / 100;
  assert.ok(tint >= 0 && tint <= 1);
  for (const mode of modes) {
    const base = selectorBody(mode);
    for (const theme of [mode, ...styles.map(style => mode + "[data-color-style='" + style + "']")]) {
      const overrides = selectorBody(theme);
      const surface = tokenHex(overrides, '--color-surface') || paletteHex(overrides, 'surface');
      const title = tokenHex(overrides, '--color-text') || tokenHex(base, '--color-text');
      for (const kind of ['input', 'assistant', 'planning', 'reading', 'execution', 'generation', 'collaboration', 'tooling']) {
        const token = '--color-process-' + kind;
        assert.ok(css.includes('--flow-type: var(' + token + ')'), token);
        const foreground = tokenHex(overrides, token) || tokenHex(base, token);
        const background = '#' + [1, 3, 5].map(i => {
          const channel = hex => parseInt(hex.slice(i, i + 2), 16);
          return Math.round(channel(foreground) * tint + channel(surface) * (1 - tint)).toString(16).padStart(2, '0');
        }).join('');
        for (const color of [foreground, title]) {
          assert.ok(contrastRatio(color, background) >= 4.5, theme + ' ' + kind + ' ' + color);
        }
      }
    }
  }
});

test('维护卡片使用明暗主题阴影，在线呼吸灯沿用成功状态色', () => {
  for (const mode of [':root', ":root[data-theme='dark']"]) {
    assert.match(selectorBody(mode), /--shadow-maintenance-card:/);
  }
  assert.match(selectorBody('.engine-maintenance-card'), /box-shadow: var\(--shadow-maintenance-card\)/);
  assert.match(css, /@keyframes status-breathe\s*\{[^}]*var\(--color-status-success\)/);
});

test('极光风格覆盖浅色和暗色氛围 token，不重定义状态色与代码配色', () => {
  const light = selectorBody(":root[data-color-style='aurora']");
  const dark = selectorBody(":root[data-theme='dark'][data-color-style='aurora']");

  for (const body of [light, dark]) {
    for (const token of ['--color-primary', '--color-bg', '--color-sidebar-bg', '--color-user-bubble', '--color-process-surface', '--color-brand-mark', '--color-focus-ring', '--theme-on-primary']) {
      assert.match(body, new RegExp(`${token}:`), `${token} should be defined`);
    }
    assert.doesNotMatch(body, /--color-status-(?:success|danger|warning|interrupted):/);
    assert.doesNotMatch(body, /--color-code-(?:bg|header|border|text|muted):/);
  }
});

test('三档内容字号提供正文、辅助内容和代码的独立字号与行高', () => {
  for (const scale of ['compact', 'standard', 'large']) {
    const body = selectorBody(`:root[data-text-scale='${scale}']`);
    for (const token of ['--theme-font-content', '--theme-font-content-small', '--theme-font-content-large', '--theme-font-code', '--theme-line-height-content', '--theme-line-height-small', '--theme-line-height-code']) {
      assert.match(body, new RegExp(`${token}:`), `${scale} should define ${token}`);
    }
    assert.doesNotMatch(body, /--text-(?:xs|sm|base|lg):/, `${scale} should not resize shared UI utilities`);
  }
});

test('极光与高级透明效果有明确的明暗组合覆盖', () => {
  assert.match(css, /:root\[data-color-style='aurora'\]\[data-advanced-theme='true'\]/);
  assert.match(css, /:root\[data-theme='dark'\]\[data-color-style='aurora'\]\[data-advanced-theme='true'\]/);
});

test('处理过程表面在四种明暗色彩组合及透明模式中都有明确颜色', () => {
  for (const selector of [':root', ":root[data-theme='dark']", ":root[data-color-style='aurora']", ":root[data-theme='dark'][data-color-style='aurora']"]) {
    assert.match(selectorBody(selector), /--color-process-surface:/);
  }
  assert.match(selectorBody(":root[data-advanced-theme='true']"), /--color-process-surface:/);
  assert.match(selectorBody(":root[data-theme='dark'][data-advanced-theme='true']"), /--color-process-surface:/);
  assert.match(selectorBody(":root[data-color-style='aurora'][data-advanced-theme='true']"), /--color-process-surface:/);
  assert.match(selectorBody(":root[data-theme='dark'][data-color-style='aurora'][data-advanced-theme='true']"), /--color-process-surface:/);
});

test('默认中性主题的处理过程与用户气泡保持克制且明确的层级差异', () => {
  assert.equal(tokenHex(selectorBody(':root'), '--color-user-bubble'), '#f3f3f3');
  assert.equal(tokenHex(selectorBody(':root'), '--color-process-surface'), '#fafafa');
  assert.equal(tokenHex(selectorBody(":root[data-theme='dark']"), '--color-user-bubble'), '#2a2a2a');
  assert.equal(tokenHex(selectorBody(":root[data-theme='dark']"), '--color-process-surface'), '#222222');
  assert.match(selectorBody(":root[data-advanced-theme='true']"), /--color-process-surface:\s*rgb\(250 250 250/);
  assert.match(selectorBody(":root[data-theme='dark'][data-advanced-theme='true']"), /--color-process-surface:\s*rgb\(34 34 34/);
});

test('极光明暗模式为透明面板提供对应底层色', () => {
  assert.match(selectorBody(":root[data-color-style='aurora']"), /--theme-backdrop-base:\s*#f7f8ff/);
  assert.match(selectorBody(":root[data-theme='dark'][data-color-style='aurora']"), /--theme-backdrop-base:\s*#12131d/);
});

test('高级透明效果在不支持毛玻璃时提升面板不透明度', () => {
  assert.match(css, /@supports not \(backdrop-filter: blur\(1px\)\)[\s\S]*--theme-panel-opacity: max\(var\(--theme-panel-opacity-input\), 0\.88\)/);
  assert.match(css, /@supports not \(backdrop-filter: blur\(1px\)\)[\s\S]*--theme-glass-blur: 0px/);
});

test('所有明暗色彩组合的品牌按钮文字达到普通文字对比度', () => {
  for (const selector of selectors) {
    const body = selectorBody(selector);
    const foreground = tokenHex(body, '--theme-on-primary');
    const background = tokenHex(body, '--color-primary');
    assert.ok(foreground && background, `${selector} should define solid primary colors`);
    assert.ok(contrastRatio(foreground, background) >= 4.5, `${selector} primary button contrast should be at least 4.5:1`);
  }
});
