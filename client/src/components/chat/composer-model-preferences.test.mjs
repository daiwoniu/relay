import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileProjectModelPreferences, resolveComposerModelPreferences } from './composer-model-preferences.ts';

const user={defaultEngine:'codex',defaultModelId:'sol',defaultReasoningEffort:'medium',defaultServiceTier:'ultrafast'};
test('新会话继承同引擎账号默认，已有会话及明确草稿优先且保留null',()=>{
  assert.deepEqual(resolveComposerModelPreferences('codex',user),{modelId:'sol',reasoningEffort:'medium',serviceTier:'ultrafast'});
  const follow={modelId:null,reasoningEffort:null,serviceTier:null};
  assert.equal(resolveComposerModelPreferences('codex',user,follow),follow);
  assert.equal(resolveComposerModelPreferences('codex',user,undefined,follow),follow);
  assert.deepEqual(resolveComposerModelPreferences('codebuddy',user),follow);
  assert.deepEqual(resolveComposerModelPreferences('codex',null),follow);
  assert.deepEqual(resolveComposerModelPreferences('codex',{defaultEngine:'codex',defaultModelId:'old'}),{modelId:'old',reasoningEffort:null,serviceTier:null});
});

test('项目模型覆盖同引擎账号设置，包含明确跟随引擎默认的情况', () => {
  const automatic = { modelId: null, reasoningEffort: null, serviceTier: null };
  const project = { engine: 'codex', ...automatic };
  assert.deepEqual(resolveComposerModelPreferences('codex', user, undefined, undefined, project), automatic);
  const draft = { ...automatic, modelId: 'manual' };
  assert.equal(resolveComposerModelPreferences('codex', user, undefined, draft, project), draft);
  assert.equal(resolveComposerModelPreferences('codex', user, automatic, draft, project), automatic);
  assert.deepEqual(resolveComposerModelPreferences('codex', user, undefined, undefined, { ...project, engine: 'codebuddy' }),
    { modelId: 'sol', reasoningEffort: 'medium', serviceTier: 'ultrafast' });
});

test('项目目录确认模型或选项失效后临时回退，未知目录保留已保存的选择', () => {
  const saved = { engine: 'codex', modelId: 'sol', reasoningEffort: 'high', serviceTier: 'ultrafast' };
  assert.equal(reconcileProjectModelPreferences(saved).preferences, saved);
  assert.deepEqual(reconcileProjectModelPreferences(saved, []), {
    preferences: { engine: 'codex', modelId: null, reasoningEffort: null, serviceTier: null }, missingModel: true,
  });
  assert.deepEqual(reconcileProjectModelPreferences(saved, [
    { id: 'sol', reasoning: { supported: true, options: [{ id: 'high' }] }, serviceTiers: [] },
  ]), { preferences: { ...saved, serviceTier: null }, missingModel: false });
});
