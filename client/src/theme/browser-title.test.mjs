import test from 'node:test';
import assert from 'node:assert/strict';
import { browserTitle } from './browser-title.ts';

test('标题保留页面和待处理数量，清空时恢复 Relay', () => {
  assert.equal(browserTitle('chat', '  星河  ', 0), '星河');
  assert.equal(browserTitle('chat', '', 2), '[待处理 2] Relay');
  assert.equal(browserTitle('task_workbench', '星河', 3), '[待处理 3] 任务工作台 · 星河');
  assert.equal(browserTitle('news_admin', '星河', 0), 'AI 情报管理 · 星河');
  assert.equal(browserTitle('analytics_admin', undefined, 0), '访问统计 · Relay');
});

test('公开页面及登录前不暴露账号标题和待处理数量', () => {
  for (const page of ['public_share', 'login', 'password_change', 'unknown', null, undefined]) {
    assert.equal(browserTitle(page, '星河', 4), 'Relay');
  }
  assert.equal(browserTitle('news', '星河', 3), 'AI 情报 · Relay');
  assert.equal(browserTitle('tools', '星河', 2), '工具集 · Relay');
});
