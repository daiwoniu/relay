import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { buildSandboxedHtmlDocument, buildVisualizationThemeVariables } from './html-preview-document.ts';
import { loadHtmlPreviewImages, planHtmlPreviewImages } from './html-preview-images.ts';

const panelSource = [
  fs.readFileSync(new URL('./RightPanel.tsx', import.meta.url), 'utf8'),
  fs.readFileSync(new URL('./RightPanelContent.tsx', import.meta.url), 'utf8'),
  fs.readFileSync(new URL('./useHtmlPreviewDocument.ts', import.meta.url), 'utf8'),
].join('\n');
const storeSource = fs.readFileSync(new URL('../../stores/chat.ts', import.meta.url), 'utf8');

function createPreviewBridgeHarness(documentHtml) {
  const script = documentHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, '应注入 Relay 桥接脚本');
  const listeners = new Map();
  const queuedMicrotasks = [];
  const messages = [];
  const section = { getBoundingClientRect: () => ({ top: 480 }) };
  class MockElement {
    closest() {
      return { getAttribute: () => '#details' };
    }
  }
  const document = {
    readyState: 'loading',
    body: section,
    createElement: () => ({ id: '', style: {}, setAttribute() {}, isConnected: false }),
    addEventListener: (type, listener) => listeners.set(type, listener),
    getElementById: (id) => id === 'details' ? section : null,
    getElementsByName: () => [],
  };
  new Function('document', 'Element', 'parent', 'window', 'queueMicrotask', script)(
    document,
    MockElement,
    { postMessage: (message) => messages.push(message) },
    { scrollY: 20 },
    (callback) => queuedMicrotasks.push(callback),
  );
  return { listeners, messages, queuedMicrotasks, MockElement };
}

test('HTML 文件标签保存源码或可视化模式', () => {
  assert.match(storeSource, /htmlPreviewMode\?: HtmlPreviewMode/);
  assert.doesNotMatch(storeSource, /htmlPreviewScriptsEnabled/);
  assert.match(panelSource, /getFilePreviewView\(activeTab\) === 'preview'/);
  assert.match(panelSource, /previewView: mode/);
  assert.match(panelSource, /htmlPreviewMode: mode === 'preview' \? 'visualization'/);
});

test('HTML 工具栏提供可视化和源码切换', () => {
  assert.match(panelSource, /isHtmlPreview \? '可视化' : '预览'/);
  assert.match(panelSource, /aria-label=\{isHtmlPreview \? 'HTML 预览模式' : '文件预览模式'\}/);
  assert.match(panelSource, /disabled=\{disabled\}/);
  assert.match(panelSource, /workspace-preview-viewbar/);
  assert.match(panelSource, /workspace-preview-modes/);
  assert.doesNotMatch(panelSource, /启用脚本|onRequestHtmlScripts|htmlPreviewScriptsEnabled/);
  assert.match(panelSource, /buildStandaloneHtmlPreview\(activeTab\.content, activeTab\.title, htmlPreviewImages\)/);
  assert.match(panelSource, /featureAction\('file_preview', 'open_external', 'preview_toolbar'\);\s*if \(!standaloneUrlRef\.current\) \{[\s\S]*?URL\.createObjectURL[\s\S]*?window\.open\(standaloneUrlRef\.current, '_blank', 'noopener,noreferrer'\)/);
});

test('可视化 iframe 使用隔离脚本沙箱且不获得同源权限', () => {
  assert.match(panelSource, /sandbox="allow-scripts"/);
  assert.doesNotMatch(panelSource, /allow-same-origin/);
  assert.match(panelSource, /referrerPolicy="no-referrer"/);
  assert.match(panelSource, /srcDoc=\{sandboxedHtmlDocument\}/);
  assert.match(panelSource, /aria-label=\{`HTML 可视化：\$\{activeTab\.title\}`\}/);
  assert.match(panelSource, /event\.source !== htmlIframeRef\.current\?\.contentWindow/);
  assert.match(panelSource, /HTML_PREVIEW_HEIGHT_MESSAGE/);
  assert.doesNotMatch(panelSource, /h-full min-h-\[20rem\].*bg-white/);
});

test('可视化文档注入最小网络白名单并禁用表单和 base URL', () => {
  const document = buildSandboxedHtmlDocument('<html><head><title>x</title></head><body><script>1</script></body></html>');
  assert.match(document, /default-src 'none'/);
  assert.match(document, /https:\/\/cdnjs\.cloudflare\.com/);
  assert.match(document, /https:\/\/esm\.sh/);
  assert.match(document, /https:\/\/cdn\.jsdelivr\.net/);
  assert.match(document, /form-action 'none'/);
  assert.match(document, /base-uri 'none'/);
  assert.doesNotMatch(document, /https:\/\/example\.com/, '网络访问应仅由明确白名单组成');
});

test('可视化文档注入官方主题变量、透明宿主和内容高度通知', () => {
  const theme = buildVisualizationThemeVariables((name) => ({
    '--color-bg': 'rgba(24, 24, 24, 0.72)',
    '--color-text': '#f1f1f1',
    '--color-surface': '#232323',
    '--color-border': '#383838',
    '--color-focus-ring': '#a3a3a3',
    '--color-primary': '#f2f2f2',
    '--color-brand-mark': '#818cf8',
    '--theme-on-primary': '#181818',
    '--theme-font-content-small': '13px',
    '--theme-font-content': '15px',
    '--theme-font-content-large': '17px',
  })[name] || '');
  const document = buildSandboxedHtmlDocument('<div>chart</div>', theme);
  assert.equal(theme['--background'], 'rgba(24, 24, 24, 0.72)');
  assert.equal(theme['--foreground'], '#f1f1f1');
  assert.equal(theme['--primary'], '#f2f2f2');
  assert.equal(theme['--primary-foreground'], '#181818');
  assert.equal(theme['--font-size-sm'], '13px');
  assert.equal(theme['--font-size-base'], '15px');
  assert.equal(theme['--font-size-lg'], '17px');
  assert.match(document, /--viz-series-1:/);
  assert.match(document, /html,body\{margin:0;[^}]*background:transparent/);
  assert.match(document, /ResizeObserver/);
  assert.match(document, /codex-inline-vis-height/);
  assert.match(panelSource, /'data-color-style', 'data-text-scale'/);
});

test('普通 HTML 直接运行页面脚本并忽略 meta refresh', () => {
  const document = buildSandboxedHtmlDocument('<html><head><meta http-equiv="refresh" content="0;url=https://example.com"></head><body><script>window.preview = 1</script></body></html>');
  assert.match(document, /script-src 'unsafe-inline' 'unsafe-eval'/);
  assert.match(document, /<script>window\.preview = 1<\/script>/);
  assert.doesNotMatch(document, /http-equiv="refresh"/i);
  assert.match(document, /closest\('a\[href\]'\)/);
});

test('HTML 图片只解析相对文件和独立 HTTPS 来源', () => {
  const images = planHtmlPreviewImages([
    './assets/my%20photo.png', '../banner.svg', './assets/my%20photo.png', 'assets/my%20photo.png?v=1',
    'https://images.example/photo.png', 'https://images.example/extras.png',
    'https://relay.example:1234/preview.png', 'http://remote.example/p.png',
    'https://*.example/p.png', '//server/share/cover.png', '%2Fetc/p.png',
    'D:/images/p.png', '%44%3a/images/p.png', '\\\\server\\share\\p.png',
    'data:image/png;base64,x', 'blob:https://relay.example/x',
  ], 'D:/project/docs/intro.html', 'https://relay.example');
  assert.deepEqual(images.origins, ['https://images.example']);
  assert.deepEqual([...images.local], [
    ['D:/project/docs/assets/my photo.png', ['./assets/my%20photo.png', 'assets/my%20photo.png?v=1']],
    ['D:/project/banner.svg', ['../banner.svg']],
  ]);
  assert.equal(planHtmlPreviewImages(['./cover.png'], '//server/share/intro.html', 'https://relay.example').local.size, 0);
});

test('HTML 本地图片加载保留成功项，跳过无权读取或超过总容量的图片', async () => {
  const local = new Map([
    ['/project/cover.png', ['cover.png', './cover.png']],
    ['/project/private.png', ['private.png']],
    ['/project/large.png', ['large.png']],
  ]);
  const signal = new AbortController().signal;
  const readPaths = [];
  const images = await loadHtmlPreviewImages(local, async (path) => {
    readPaths.push(path);
    if (path.endsWith('/private.png')) throw new Error('denied');
    return { size: path.endsWith('/large.png') ? 20 * 1024 * 1024 : 1 };
  }, async () => 'data:image/png;base64,eA==', signal);
  assert.deepEqual(readPaths, [...local.keys()]);
  assert.deepEqual(images, [[['cover.png', './cover.png'], 'data:image/png;base64,eA==']]);
});

test('HTML 沙箱先安装策略，图片引用只扩展图片资源白名单', () => {
  const source = '</script>.png';
  const images = { origins: ['https://images.example'], inline: [[[source, './cover.png'], 'data:image/png;base64,eA==']] };
  const content = '<!-- <head> --><html><head><title>preview</title></head><body><img src="cover.png"></body></html>';
  const result = buildSandboxedHtmlDocument(content, {}, { images, standalone: true });
  assert.match(result, /^<!doctype html><meta http-equiv="Content-Security-Policy"/);
  assert.match(result, /img-src[^;]*https:\/\/images\.example/);
  assert.doesNotMatch(result, /(?:script|connect|style)-src[^;]*images\.example/);
  const script = result.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.doesNotMatch(script, /<\/script>/);
  const urls = new Map([[source, source], ['./cover.png', './cover.png'], ['private.png', 'private.png']]);
  const imageNodes = [...urls.keys()].map((key) => ({
    getAttribute: () => key,
    setAttribute: (_attr, value) => urls.set(key, value),
  }));
  const callbacks = [];
  new Function('document', script)({
    addEventListener: (_event, callback) => callbacks.push(callback),
    querySelectorAll: () => imageNodes,
  });
  callbacks[0]();
  assert.equal(urls.get(source), 'data:image/png;base64,eA==');
  assert.equal(urls.get('./cover.png'), 'data:image/png;base64,eA==');
  assert.equal(urls.get('private.png'), 'private.png');
});

test('可视化默认加载白名单中的图表和组件脚本', () => {
  const rendered = buildSandboxedHtmlDocument('<div></div>');
  assert.match(rendered, /script-src[^;]+https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/charts\//);
  assert.match(rendered, /script-src[^;]+https:\/\/persistent\.oaistatic\.com\/plugins\/visualize\/widgets\//);
  assert.doesNotMatch(rendered, /connect-src[^;]+persistent\.oaistatic\.com/);
});

test('原始 Visualize HTML 可以切换方案', () => {
  const markup = '<div class="viz-carousel"><section data-variant="使用总览"></section><section data-variant="排障优先" hidden></section></div><main>共享明细</main>';
  const preview = buildSandboxedHtmlDocument(markup);
  const script = preview.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  assert.match(preview, /\.viz-carousel>\[data-variant\]\[hidden\]\{display:none!important\}/);
  const panels = [{ hidden: false, dataset: { variant: '使用总览' } }, { hidden: true, dataset: { variant: '排障优先' } }];
  const callbacks = [];
  const carousel = {
    dataset: { previousLabel: '上一方案', nextLabel: '下一方案' },
    querySelector() { return this.controls; },
    querySelectorAll(selector) { return selector === ':scope > [data-variant]' ? panels : []; },
    prepend(controls) { this.controls = controls; },
  };
  const document = {
    readyState: 'loading',
    querySelectorAll(selector) { return selector === '.viz-carousel' ? [carousel] : []; },
    createElement() {
      return {
        style: {}, setAttribute() {},
        addEventListener(event, handler) { this[event] = handler; },
        append(...children) { this.children = children; },
      };
    },
    addEventListener(event, callback) { if (event === 'DOMContentLoaded') callbacks.push(callback); },
  };
  new Function('document', script)(document);
  const installCarousel = callbacks.at(-1);
  installCarousel();
  const { controls } = carousel;
  const [previous, status, next] = controls.children;
  assert.deepEqual([previous.textContent, status.textContent, next.textContent], ['上一方案', '1 / 2 · 使用总览', '下一方案']);
  next.click();
  assert.deepEqual(panels.map(({ hidden }) => hidden), [true, false]);
  assert.equal(carousel.dataset.activeVariant, '排障优先');
  assert.equal(status.textContent, '2 / 2 · 排障优先');
  previous.click();
  assert.deepEqual(panels.map(({ hidden }) => hidden), [false, true]);
  installCarousel();
  assert.equal(carousel.controls, controls);
  assert.match(preview, /<main>共享明细<\/main>/);
});

test('高度桥接使用真实内容边界并允许内容收缩', () => {
  const document = buildSandboxedHtmlDocument('<div>chart</div>');
  assert.match(document, /relay-preview-measure/);
  assert.match(document, /body\.offsetHeight/);
  assert.match(document, /MutationObserver/);
  assert.doesNotMatch(document, /documentElement\.scrollHeight/);
  const script = document.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, '应注入 Relay 桥接脚本');
  assert.doesNotThrow(() => new Function(script), '注入的桥接脚本必须是有效 JavaScript');
});

test('页内锚点通过消息桥接滚动外层预览容器', () => {
  const document = buildSandboxedHtmlDocument('<a href="#details">详情</a><section id="details">内容</section>');
  assert.match(document, /codex-inline-vis-anchor/);
  assert.match(document, /getElementById/);
  assert.match(document, /parent\.postMessage\(\{type:"codex-inline-vis-anchor",top\}/);
  assert.match(panelSource, /HTML_PREVIEW_ANCHOR_MESSAGE/);
  assert.match(panelSource, /htmlPreviewScrollRef/);
  assert.match(panelSource, /scrollContainer\.scrollTo/);
});

test('页内锚点保留原生行为并尊重页面取消跳转', () => {
  const document = buildSandboxedHtmlDocument('<a href="#details">详情</a><section id="details">内容</section>');
  const cancelled = createPreviewBridgeHarness(document);
  const cancelledEvent = { target: new cancelled.MockElement(), defaultPrevented: false, preventDefault: () => assert.fail('页内锚点不应被桥接脚本取消') };
  cancelled.listeners.get('click')(cancelledEvent);
  assert.equal(cancelled.messages.length, 0, '应等待页面点击处理完成后再上报');
  cancelledEvent.defaultPrevented = true;
  cancelled.queuedMicrotasks.splice(0).forEach((callback) => callback());
  assert.equal(cancelled.messages.length, 0, '页面取消跳转时不应滚动外层容器');

  const allowed = createPreviewBridgeHarness(document);
  const allowedEvent = { target: new allowed.MockElement(), defaultPrevented: false, preventDefault: () => assert.fail('页内锚点不应被桥接脚本取消') };
  allowed.listeners.get('click')(allowedEvent);
  allowed.queuedMicrotasks.splice(0).forEach((callback) => callback());
  assert.deepEqual(allowed.messages, [{ type: 'codex-inline-vis-anchor', top: 500 }]);
});
