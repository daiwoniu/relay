import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import * as jsx from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import { responsibilityClassificationNotice, responsibilityEvidenceReasons } from './workspace-console-view-model.ts';
import { loadWorkbenchDetailSnapshot } from './workspace-task-detail.ts';

const compiled = ts.transpileModule(fs.readFileSync(new URL('./WorkspaceResponsibilityNotice.tsx', import.meta.url), 'utf8'), {
  compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const module = { exports: {} };
new Function('require', 'module', 'exports', compiled)(name => {
  if (name === 'react/jsx-runtime') return jsx;
  if (name === './workspace-console-view-model.ts') return { responsibilityClassificationNotice, responsibilityEvidenceReasons };
  throw new Error(`Unexpected dependency: ${name}`);
}, module, module.exports);
const render = responsibility => renderToStaticMarkup(React.createElement(module.exports.default, { responsibility }));

test('完整或尚未加载的快照不显示分类提示，旧快照缺少数量时不编造零', () => {
  assert.equal(render(null), '');
  assert.equal(render({ complete: true,relationCoverage:'complete' }), '');
  assert.match(render({complete:true}),/部分飞书关联尚未核实/);
  const html = render({ complete: false });
  assert.match(html, /role="status"/);
  assert.match(html, /当前数据不代表完整责任清单/);
  assert.doesNotMatch(html, /0 个|undefined|更新失败|查询失败/);
});

test('详情独立刷新取得分类不完整的新快照时，使用详情自己的数量', async () => {
  const main = { complete: true, unverifiedCount: 0,relationCoverage:'complete' };
  const fresh = { complete: false, unverifiedCount: 3, error: null, stale: false,
    items: [], workbenchItems: [{ workItemId: '123' }] };
  const detail = await loadWorkbenchDetailSnapshot({ kind: 'group', id: '123' }, async () => ({}),
    async force => { assert.equal(force, true); return fresh; }, main);
  assert.equal(render(main), '');
  const html = render(detail.responsibility);
  assert.match(html, /3 个候选待核实/);
  assert.equal((html.match(/role="status"/g) ?? []).length, 1);
  assert.equal(render({ complete: true, unverifiedCount: 0,relationCoverage:'complete' }), '');
});

test('全局责任数量只出现在主列表，单项详情不重复全局警告', () => {
  const page = fs.readFileSync(new URL('./WorkspaceConsolePage.tsx', import.meta.url), 'utf8');
  assert.equal((page.match(/<WorkspaceResponsibilityNotice responsibility=\{responsibility\}/g) ?? []).length, 1);
  assert.equal((page.match(/<WorkspaceResponsibilityNotice responsibility=\{detailResponsibility\}/g) ?? []).length, 0);
  assert.doesNotMatch(page, /responsibilityClassificationNotice\(/);
});

test('旧快照忽略已结束节点的未完子任务，仍列出确实缺少状态证据的工作项', () => {
  const endedNode = { workItemId: '124', title: '已过验收的工作项', reasons: ['unfinished_subtask_in_completed_node'] };
  assert.equal(render({ complete: false, unverifiedCount: 1, relationCoverage: 'complete', workbenchItems: [endedNode] }), '');
  const html = render({ complete: false, unverifiedCount: 2, relationCoverage: 'complete',
    items: [{ workItemId: '789' }],
    workbenchItems: [
      endedNode,
      { workItemId: '123', title: '接口回归验证', reasons: ['unknown_subtask_node'],
        mySubtasks: [
          { id: '456', title: '回归测试', nodeName: '测试验收', phase: 'unknown', passed: false },
          { id: '457', title: '已验收子任务', phase: 'completed', passed: true },
        ] },
      { workItemId: '789', title: '已分类事项', reasons: ['unmapped_role'] },
    ],
  });
  assert.match(html, /还有 1 个候选待核实/);
  assert.match(html, /接口回归验证（工作项 123）/);
  assert.match(html, /未完成子任务的所属节点状态待核实/);
  assert.match(html, /子任务「回归测试」（456） · 节点「测试验收」/);
  assert.doesNotMatch(html, /已过验收的工作项|已验收子任务|已分类事项/);
});
