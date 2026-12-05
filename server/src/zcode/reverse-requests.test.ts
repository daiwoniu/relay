import assert from 'node:assert/strict';
import test from 'node:test';
import { zcodeInteractionAdapter } from './adapter.js';
import { ZCODE_USER_INPUT_METHOD, zcodeHostResponse } from './reverse-requests.js';

test('ZCode 4.1.2 按问题位置接收多选、计划确认和 MCP 表单回答', () => {
  const request = {
    requestId: 'server-4',
    method: ZCODE_USER_INPUT_METHOD,
    params: {
      schema: { interaction: 'plan_approval' },
      questions: [
        { question: 'Review this implementation plan.', options: [{ label: 'Approve', value: 'approve' }] },
        { question: '选择范围', multiSelect: true, options: [{ label: 'A', value: 'A' }, { label: 'B', value: 'B' }] },
      ],
    },
  };
  const normalized = zcodeInteractionAdapter.normalize(request);
  assert.equal(normalized.kind, 'user_input');
  assert.equal(normalized.autoApprovable, false);
  assert.equal(normalized.snapshot.title, '请确认 ZCode 实施计划');
  const questions = normalized.snapshot.questions as Array<Record<string, unknown>>;
  assert.equal(questions[0].id, 'answer_0');
  assert.equal(questions[1].multiSelect, true);
  assert.deepEqual(questions[0].options, [{ label: 'Approve', value: 'approve' }]);
  assert.deepEqual(zcodeInteractionAdapter.buildResponse(request, {
    action: 'submit', answers: { answer_0: ['approve'], answer_1: ['A', 'B'], unexpected: ['ignored'] },
  }), { action: 'accept', content: { answer_0: 'approve', answer_1: ['A', 'B'] } });
  assert.deepEqual(zcodeInteractionAdapter.buildResponse(request, { action: 'cancel' }), { action: 'cancel' });
  assert.throws(() => zcodeInteractionAdapter.buildResponse(request, { action: 'submit' }), /必答问题/);
  const mcp = { ...request, params: {
    schema: { interaction: 'mcp_elicitation' },
    questions: [{ question: 'Enable?', options: [{ label: 'Yes', value: 'true' }] }],
  } };
  assert.deepEqual(zcodeInteractionAdapter.buildResponse(mcp, { action: 'submit', answers: { answer_0: ['true'] } }),
    { action: 'accept', content: { answer_0: 'true' } });
});

test('ZCode MCP 文本占位选项转为输入框，提交时可省略未填的可选字段', () => {
  const request = {
    requestId: 'server-form',
    method: ZCODE_USER_INPUT_METHOD,
    params: {
      schema: { interaction: 'mcp_elicitation', requestedSchema: {
        properties: { flags: { type: 'array' }, name: { type: 'string' }, confirm: { type: 'boolean' } },
        required: ['name'],
      } },
      questions: [
        { question: '名称', options: [{ label: 'Type your answer', value: '__zcode_free_text__' }] },
        { question: '是否确认', options: [{ label: 'Yes', value: 'true' }] },
      ],
    },
  };
  const { snapshot } = zcodeInteractionAdapter.normalize(request);
  const questions = snapshot.questions as Array<Record<string, unknown>>;
  assert.deepEqual(questions[0].options, []);
  assert.equal(questions[0].required, true);
  assert.equal(questions[1].required, false);
  assert.throws(() => zcodeInteractionAdapter.buildResponse(request, {
    action: 'submit', answers: { answer_1: ['true'] },
  }), /必答问题/);
  assert.deepEqual(zcodeInteractionAdapter.buildResponse(request, {
    action: 'submit', answers: { answer_0: ['Relay'] },
  }), { action: 'accept', content: { answer_0: 'Relay' } });
});

test('ZCode 宿主能力降级使用新版响应形状且不回传请求中的凭据数据', () => {
  const requestId = 'bf1979bf-f93a-4b9f-9dcf-9e7337324e17';
  assert.deepEqual(zcodeHostResponse('wire', 'interaction/requestCredentialCipher', { requestId, value: 'private' }), {
    id: 'wire', result: { requestId, result: {
      ok: false,
      error: { code: 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE', message: 'Credential cipher host is unavailable' },
    } },
  });
  assert.equal(zcodeHostResponse('wire', 'interaction/requestCredentialCipher', {}).error?.code, -32602);
  assert.deepEqual(zcodeHostResponse(1, 'interaction/requestProviderRuntimeHeaders', {}).result, {
    headersApplied: false, errorMessage: 'Relay does not provide ZCode desktop runtime headers',
  });
});
