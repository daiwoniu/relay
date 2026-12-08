import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const assistantSource = fs.readFileSync(new URL('./AssistantMessage.tsx', import.meta.url), 'utf8');
const referenceSource = fs.readFileSync(new URL('./CodexFileReference.tsx', import.meta.url), 'utf8');
const previewHookSource = fs.readFileSync(new URL('./useFilePreview.ts', import.meta.url), 'utf8');
const markdownFoundationStyles = fs.readFileSync(new URL('../../styles/markdown-foundation.css', import.meta.url), 'utf8');

test('最终 Markdown 接入 Codex 指令插件和统一文件引用组件', () => {
  assert.match(assistantSource, /\? \[remarkGfm, remarkRelaxedStrong, remarkCodexFileDirectives, remarkHtmlBreak\]\s*: \[remarkGfm, remarkRelaxedStrong, remarkHtmlBreak\]/);
  assert.match(assistantSource, /decodeCodexFileReference\(href\)/);
  assert.match(assistantSource, /<CodexFileReference reference=\{codexReference\} projectPath=\{projectPath\} readOnly=\{readOnly\}/);
  assert.match(assistantSource, /codex-inline-vis\|::artifact-template\|:codex-file-citation/);
});

test('统一文件引用支持键盘访问和只读降级', () => {
  assert.match(referenceSource, /role="button"/);
  assert.match(referenceSource, /tabIndex=\{0\}/);
  assert.match(referenceSource, /if \(readOnly\) return <span/);
  assert.match(referenceSource, /preferredMode: reference\.preferredMode/);
  assert.match(referenceSource, /resolveCodexFileReferencePathResult\(reference\.path, projectPath\)/);
  assert.match(referenceSource, /aria-disabled="true"/);
  assert.match(referenceSource, /resolution\.reason/);
});

test('Markdown 渲染内容允许手动框选文件引用和行内代码', () => {
  assert.doesNotMatch(assistantSource, /md-link-file[^"\n]*select-none/);
  assert.doesNotMatch(referenceSource, /md-link-file[^"\n]*select-none/);
  assert.match(markdownFoundationStyles, /\.assistant-message \.markdown-body,\s*\.assistant-message \.markdown-body \*\s*\{[^}]*user-select:\s*text\s*!important;/s);
  assert.doesNotMatch(markdownFoundationStyles, /(?:^|\n)\.markdown-body,\s*\n\.markdown-body \*/);
  assert.match(assistantSource, /hasExpandedSelectionWithin\(e\.currentTarget\)/);
  assert.match(referenceSource, /hasExpandedSelectionWithin\(event\.currentTarget\)/);
});

test('文件预览只在首次打开 HTML 标签时采用首选模式', () => {
  assert.match(previewHookSource, /existing\?\.htmlPreviewMode \?\? preferredMode/);
  assert.match(previewHookSource, /options\.preferredMode \?\? 'source'/);
});

test('变更清单复用已打开的文件，失败标签重新读取，正文仍可跳到指定行', async () => {
  const bundle = buildSync({
    entryPoints: [fileURLToPath(new URL('./useFilePreview.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    external: ['react', '../../analytics/tracker', '../../api/client', '../../stores/chat', '../layout/*', '../../utils/uuid'],
  }).outputFiles[0].text;
  const tab = { id: 'tab', title: 'C:/work/Report.md' };
  const selected = [];
  const opened = [];
  const readPaths = [];
  const state = {
    rightPanelTabs: [tab], activeSessionId: null, currentProjectId: null, projects: [], sessions: [],
    setActiveTabId: (...args) => selected.push(args),
    openRightPanel: args => { opened.push(args); return tab.id; },
    updateRightPanelTab: () => true,
  };
  const useChatStore = Object.assign(selector => selector(state), { getState: () => state });
  const fixtures = {
    react: { useCallback: fn => fn },
    '../../stores/chat': { useChatStore },
    '../../api/client': { ApiError: class extends Error {} },
    '../../analytics/tracker': { tracker: { captureResult: () => () => {} } },
    '../../utils/uuid': { generateUUID: () => 'operation' },
    '../layout/file-preview-state': { buildFilePreviewUpdate: async () => ({}), getFilePreviewObjectUrl: () => undefined },
    '../layout/file-preview-request-manager': {
      filePreviewRequestManager: { begin: () => ({ generation: 1 }), isCurrent: () => true },
    },
    '../layout/file-preview-view': { isMarkdownPreview: () => true },
    '../layout/file-preview-failure': {},
    '../layout/preview-file-access': { readOpenedPreviewFile: async path => { readPaths.push(path); } },
  };
  const module = { exports: {} };
  new Function('require', 'module', 'exports', bundle)(name => {
    assert.ok(name in fixtures, name);
    return fixtures[name];
  }, module, module.exports);
  const { useFilePreview } = module.exports;
  const openFromChanges = useFilePreview(undefined, { reuseOpenTab: true });
  await openFromChanges('c:\\work\\report.md');
  assert.deepEqual(selected, [[tab.id, true]]);
  assert.equal(opened.length, 0);
  assert.equal(readPaths.length, 0);

  tab.previewError = 'missing file';
  await openFromChanges('c:\\work\\report.md');
  assert.equal(opened[0].title, tab.title);
  assert.equal(readPaths.length, 1);

  delete tab.previewError;
  await useFilePreview()(tab.title, { line: 12 });
  assert.equal(opened[1].previewLine.number, 12);
  assert.equal(readPaths.length, 2);
});
