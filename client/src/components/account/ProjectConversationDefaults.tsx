import { useEffect, useState } from 'react';
import { tracker } from '../../analytics/tracker';
import type { AuthUser } from '../../api/auth';
import type { ProjectConversationPreferencesDto, ProjectDto } from '../../generated/relay-contracts';
import { useEngineModelsStore } from '../../stores/engine-models';
import { useProjectConversationDefaults } from '../../stores/project-conversation-defaults';
import DefaultEnginePicker from '../chat/DefaultEnginePicker';
import ModelSettingsPanel from '../chat/ModelSettingsPanel';
import { normalizeModelPreferences } from '../chat/model-settings-presentation';
import { getProjectOptionLabel } from '../layout/session-project';
import { FormFeedback, formControlClassName, primaryFormButtonClassName, secondaryFormButtonClassName } from '../ui/FormControls';

import ConversationDefaultsDetails, { ConversationDefaultSummary } from './ConversationDefaultsDetails';

function samePreferences(first: ProjectConversationPreferencesDto | null, second: ProjectConversationPreferencesDto | null) {
  return first?.engine === second?.engine && first?.modelId === second?.modelId
    && first?.reasoningEffort === second?.reasoningEffort && first?.serviceTier === second?.serviceTier;
}

function ProjectDefaultsForm({ projectId, saved, draft, account, busy, onEdit }: {
  projectId: string;
  saved: ProjectConversationPreferencesDto | null;
  draft: ProjectConversationPreferencesDto | null;
  account: ProjectConversationPreferencesDto;
  busy: boolean;
  onEdit: (value: ProjectConversationPreferencesDto | null | undefined) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; message: string } | null>(null);
  const save = useProjectConversationDefaults(state => state.save);
  const engine = draft?.engine;
  const catalog = useEngineModelsStore(state => engine ? state.byEngine[engine] : undefined);
  const loadModels = useEngineModelsStore(state => state.load);
  const models = catalog?.catalog?.models ?? [];
  const missingModel = Boolean(draft?.modelId && catalog?.status === 'ready' && !models.some(model => model.id === draft.modelId));
  const normalized = draft && catalog?.status === 'ready' && !missingModel
    ? { ...draft, ...normalizeModelPreferences(models, draft) } : draft;
  const validating = Boolean(normalized && (normalized.modelId || normalized.reasoningEffort || normalized.serviceTier));
  const dirty = !samePreferences(draft, saved);
  const needsSave = !samePreferences(normalized, saved);
  const adjusted = !samePreferences(normalized, draft);

  useEffect(() => {
    if (expanded && engine) void loadModels(engine, { refresh: true }).catch(() => undefined);
  }, [engine, expanded, loadModels]);

  const edit = (value: ProjectConversationPreferencesDto | null) => {
    onEdit(samePreferences(value, saved) ? undefined : value);
    setFeedback(null);
  };

  const apply = async () => {
    try {
      await save(projectId, normalized);
      onEdit(undefined);
      setFeedback({ error: false, message: '项目默认设置已保存' });
    } catch (error) {
      setFeedback({ error: true, message: error instanceof Error ? error.message : '保存失败，请重试' });
    }
  };

  return <>
    <label className="conversation-defaults__project block">
      <span className="conversation-defaults__label block">使用</span>
      <select aria-label="项目默认值使用方式" className={formControlClassName} disabled={busy}
        value={draft ? 'custom' : 'inherit'}
        onChange={event => {
          const custom = event.target.value === 'custom';
          edit(custom ? saved ?? account : null);
          setExpanded(false);
        }}>
        <option value="inherit">跟随账号默认</option>
        <option value="custom">自定义</option>
      </select>
    </label>
    {(!draft || dirty) && <p>当前生效 <ConversationDefaultSummary {...(saved ?? account)} /></p>}
    {normalized && <ConversationDefaultsDetails title="引擎与模型" value={normalized} settingKey="project_conversation_default"
      open={expanded} onOpenChange={setExpanded}>
      <fieldset disabled={busy} className="conversation-defaults__project">
        <DefaultEnginePicker label="项目默认引擎" value={normalized.engine} pending={busy}
          onChange={engine => {
            if (engine !== normalized.engine) edit({ engine, modelId: null, reasoningEffort: null, serviceTier: null });
          }} />
        <ModelSettingsPanel embedded deferSubmission engineId={normalized.engine} models={models}
          modelId={normalized.modelId} reasoningEffort={normalized.reasoningEffort} serviceTier={normalized.serviceTier}
          error={catalog?.error}
          notice={missingModel ? '已保存的模型不可用，请重新选择。' : adjusted ? '部分模型选项已失效，保存后将恢复为模型默认。'
            : catalog?.status === 'loading' ? '正在加载模型目录…' : null}
          onModelChange={modelId => edit({ ...normalized, ...normalizeModelPreferences(models, { ...normalized, modelId }) })}
          onReasoningChange={reasoningEffort => edit({ ...normalized, reasoningEffort })}
          onServiceTierChange={serviceTier => edit({ ...normalized, serviceTier })} />
      </fieldset>
    </ConversationDefaultsDetails>}
    <div className="conversation-defaults__actions">
      <button type="button" className={secondaryFormButtonClassName} disabled={busy || !dirty}
        onClick={() => {
          tracker.action({ feature: 'settings', action: 'cancel', surface: 'settings', settingKey: 'project_conversation_default' });
          edit(saved);
          setExpanded(false);
        }}>取消修改</button>
      <button type="button" className={primaryFormButtonClassName}
        disabled={busy || !needsSave || missingModel || (validating && !catalog?.catalog)}
        onClick={() => { void apply(); }}>保存项目默认值</button>
    </div>
    <FormFeedback message={feedback?.message ?? ''} error={feedback?.error} />
  </>;
}

export default function ProjectConversationDefaults({ projects, user }: { projects: ProjectDto[]; user: AuthUser }) {
  const [selectedId, setSelectedId] = useState('');
  const [drafts, setDrafts] = useState<Record<string, ProjectConversationPreferencesDto | null | undefined>>({});
  const { defaults, loading, saving, error, load } = useProjectConversationDefaults();
  const projectId = projects.find(project => project.id === selectedId)?.id
    ?? projects.find(project => project.id === user.defaultProjectId)?.id ?? projects[0]?.id;
  const saved = defaults?.find(entry => entry.projectId === projectId)?.preferences ?? null;
  const account = {
    engine: user.defaultEngine, modelId: user.defaultModelId,
    reasoningEffort: user.defaultReasoningEffort ?? null, serviceTier: user.defaultServiceTier ?? null,
  };

  return <section className="conversation-defaults__project-group">
    <h4>按项目设置</h4>
    <p>仅应用于你在该项目中新建的对话。</p>
    {projectId ? <>
      <label className="conversation-defaults__project block">
        <span className="conversation-defaults__label block">配置项目</span>
        <select aria-label="配置项目" className={formControlClassName} value={projectId} disabled={saving}
          onChange={event => {
            tracker.action({ feature: 'settings', action: 'select_project', surface: 'settings', settingKey: 'project_conversation_default' });
            setSelectedId(event.target.value);
          }}>
          {projects.map(project => <option key={project.id} value={project.id}>
            {getProjectOptionLabel(project)}
          </option>)}
        </select>
      </label>
      {defaults && <ProjectDefaultsForm key={projectId} projectId={projectId} saved={saved} account={account}
        draft={drafts[projectId] === undefined ? saved : drafts[projectId]}
        busy={loading || saving} onEdit={value => setDrafts(current => ({ ...current, [projectId]: value }))} />}
      {!defaults && !error && <p role="status">正在读取项目默认设置…</p>}
      {error && <div className="conversation-defaults__actions">
        <FormFeedback message={error} error />
        <button type="button" className={secondaryFormButtonClassName} disabled={loading || saving}
          onClick={() => {
            tracker.action({ feature: 'settings', action: 'retry', surface: 'settings', settingKey: 'project_conversation_default' });
            void load();
          }}>重新读取</button>
      </div>}
    </> : <p>暂无可新建对话的项目。</p>}
  </section>;
}
