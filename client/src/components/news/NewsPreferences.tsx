import FailureNotice from '../ui/FailureNotice';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { NewsPersonalPreferencesDto, NewsPersonalRuleDto } from '../../generated/relay-contracts';
import type { NewsRuleMatchStats } from '../../api/news';
import { featureAction } from '../../analytics/features';
import { NEWS_RULE_FIELDS as FIELDS, sameNewsRule } from './news-page-state';
import '../../styles/news-preferences.css';

const RULE_GROUPS = [['follow', '关注'], ['mute', '屏蔽']] as const;
const EMPTY_FIELDS = { category: '', topic: '', entity: '', source: '', eventType: '' };
type NewsRuleField = (typeof FIELDS)[number][0];
export type NewsRuleOptions = Record<NewsRuleField, Array<{ value: string; label: string }>>;

export default function NewsPreferences({ preferences, options, matchStats, busy, onSave, onClose }: {
  preferences: NewsPersonalPreferencesDto;
  options: NewsRuleOptions;
  matchStats: NewsRuleMatchStats | null;
  busy: boolean;
  onSave: (next: NewsPersonalPreferencesDto) => Promise<boolean>;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const editorRef = useRef<HTMLHeadingElement>(null);
  const [kind, setKind] = useState<'follow' | 'mute'>('follow');
  const [fields, setFields] = useState(EMPTY_FIELDS);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const labelFor = (key: NewsRuleField, value: string) => options[key].find((option) => option.value === value)?.label ?? value;
  const resetEditor = () => {
    setEditingId(null);
    setFields(EMPTY_FIELDS);
    setError('');
  };
  const edit = (rule: NewsPersonalRuleDto) => {
    featureAction('news', 'section', 'news');
    setEditingId(rule.id);
    setKind(rule.kind);
    setFields({ category: rule.category ?? '', topic: rule.topic ?? '', entity: rule.entity ?? '', source: rule.source ?? '', eventType: rule.eventType ?? '' });
    setError('');
    editorRef.current?.focus();
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const conditions = Object.fromEntries(Object.entries(fields).filter(([, value]) => value.trim()).map(([key, value]) => [key, value.trim().toLowerCase()]));
    if (!Object.keys(conditions).length) { setError('请至少选择一个条件'); return; }
    const rule: NewsPersonalRuleDto = { id: editingId ?? crypto.randomUUID(), kind, ...conditions };
    if (preferences.rules.some((entry) => entry.id !== editingId && sameNewsRule(entry, rule))) {
      setError('已存在相同的规则');
      return;
    }
    setError('');
    const rules = editingId ? preferences.rules.map((existing) => existing.id === editingId ? rule : existing) : [...preferences.rules, rule];
    if (await onSave({ rules })) resetEditor();
    else setError('规则保存失败，请重试。');
  };
  const remove = async (id: string) => {
    setError('');
    if (await onSave({ rules: preferences.rules.filter((entry) => entry.id !== id) })) {
      if (editingId === id) resetEditor();
    } else setError('规则移除失败，请重试。');
  };

  return <dialog ref={dialogRef} className="news-preferences-dialog" aria-labelledby="news-preferences-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div>
      <header className="news-preferences-head">
        <div><h2 id="news-preferences-title">阅读设置</h2><p>关注与屏蔽规则只影响你自己的资讯流。</p></div>
        <div className="news-preferences-head-actions">
          <button type="button" className="news-preferences-editor-link" onClick={() => { featureAction('news', 'section', 'news'); editorRef.current?.focus(); }}>规则编辑</button>
          <button type="button" className="news-preferences-close" onClick={onClose} aria-label="关闭阅读设置">×</button>
        </div>
      </header>
      <div className="news-preferences-layout">
        <div className="news-preferences-rules">
          {RULE_GROUPS.map(([group, label]) => {
            const rules = preferences.rules.filter((entry) => entry.kind === group);
            return <section className="news-preferences-group" key={group} aria-labelledby={`news-pref-${group}`}>
              <h3 id={`news-pref-${group}`}>{label} <span>{rules.length}</span></h3>
              {!rules.length && <p className="news-preferences-empty">{group === 'follow' ? '还没有关注规则。添加后可在「我的关注」中查看。' : '还没有屏蔽规则。'}</p>}
              {rules.map((rule) => <div className="news-preferences-rule" key={rule.id} data-editing={editingId === rule.id}>
                <div className="news-preferences-conditions">
                  {FIELDS.filter(([key]) => rule[key]).map(([key, field]) => <span key={key}><small>{field}</small>{labelFor(key, rule[key]!)}</span>)}
                </div>
                <div className="news-preferences-rule-actions">
                  <span>{matchStats ? `近 48 小时 · ${matchStats.truncated ? '至少 ' : ''}${matchStats.counts[rule.id] ?? 0} 条` : '暂无匹配统计'}</span>
                  <button type="button" disabled={busy} onClick={() => edit(rule)}>编辑</button>
                  <button type="button" disabled={busy} onClick={() => void remove(rule.id)}>移除</button>
                </div>
              </div>)}
            </section>;
          })}
        </div>
        <form onSubmit={(event) => void save(event)} className="news-preferences-form">
          <h3 ref={editorRef} tabIndex={-1}>{editingId ? '编辑规则' : '添加规则'}</h3>
          <p>至少选一项。多项条件需要同时满足。</p>
          <div className="news-preferences-grid">
            <label className="news-preferences-kind">操作
              <select value={kind} onChange={(event) => setKind(event.target.value as 'follow' | 'mute')}><option value="follow">关注</option><option value="mute">屏蔽</option></select>
            </label>
            {FIELDS.map(([key, label]) => {
              const value = fields[key];
              return <label key={key}>{label}<select value={value} onChange={(event) => setFields((previous) => ({ ...previous, [key]: event.target.value }))}>
                <option value="">不限</option>
                {value && !options[key].some((option) => option.value === value) && <option value={value}>原规则：{value}</option>}
                {options[key].map((option) => <option value={option.value} key={option.value}>{option.label}</option>)}
              </select></label>;
            })}
          </div>
          {error && <p className="news-preferences-error" role="alert"><FailureNotice error={error} /></p>}
          <div className="news-preferences-form-actions">
            <button type="submit" disabled={busy || (!editingId && preferences.rules.length >= 100)}>{editingId ? '保存修改' : '添加规则'}</button>
            {editingId && <button type="button" disabled={busy} onClick={resetEditor}>取消编辑</button>}
          </div>
        </form>
      </div>
    </div>
  </dialog>;
}
