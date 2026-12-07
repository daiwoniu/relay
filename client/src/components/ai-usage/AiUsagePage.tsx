import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { AI_USAGE_ENGINES, type AiUsageDays, type AiUsageReport, type AiUsageRow } from '../../../../server/src/analytics/ai-usage-contract';
import { featureAction } from '../../analytics/features';
import { requestJson } from '../../api/client';
import { getEnginePresentation } from '../../engine/catalog';
import type { EngineId } from '../../generated/relay-contracts';
import RelayLogo from '../brand/RelayLogo';
import Tooltip from '../ui/Tooltip';
import { buildBuckets, compact, exact, group, modelKey, modelName, percent, shortDate, sum, usageOptions, type UsageOption } from './usage-model';
import './ai-usage.css';

const engineColor = (id: EngineId) => getEnginePresentation(id).badgeColor;
const engineName = (id: EngineId) => getEnginePresentation(id).label;
const usageEngines = AI_USAGE_ENGINES.map(getEnginePresentation);
const track = (action: string) => featureAction('ai_usage', action, 'admin');
const ioColors = { input: '#2357ad', output: '#789ecf' };

function Info({ label, text }: { label: string; text: string }) {
  return <Tooltip asChild pinOnClick placement="bottom" content={text}>
    <button type="button" className="usage-info" aria-label={label} onClick={() => track('details')}><span aria-hidden="true">i</span></button>
  </Tooltip>;
}

function Segments<T extends string>({ label, value, options, change }: { label: string; value: T; options: [T, string][]; change: (value: T) => void }) {
  return <div className="usage-segments" role="group" aria-label={label}>{options.map(([id, name]) =>
    <button key={id} type="button" aria-pressed={value === id} onClick={() => { if (value !== id) change(id); }}>{name}</button>)}</div>;
}

function Choice({ label, value, change, children }: { label: string; value: string; change: (value: string) => void; children: ReactNode }) {
  return <label className="usage-choice">{label}<select value={value} onChange={event => change(event.target.value)}>{children}</select></label>;
}

function Composition({ parts, scale }: { parts: { id: string; color: string; value: number }[]; scale: number }) {
  return <div className="usage-composition" aria-hidden="true">{scale > 0 && parts.map(part =>
    <i key={part.id} style={{ width: `${part.value / scale * 100}%`, backgroundColor: part.color }} />)}</div>;
}

function Numbers({ report, rows, total }: { report: AiUsageReport; rows: AiUsageRow[]; total: number }) {
  const input = sum(rows, 'input'), output = sum(rows, 'output');
  const covered = sum(rows, 'cacheCoveredInput'), cached = sum(rows, 'cacheRead');
  return <section className="usage-overview" aria-labelledby="usage-overview-heading">
    <div><h2 id="usage-overview-heading">用量总览</h2><p className="usage-muted">{shortDate(report.days[0])} – {shortDate(report.days[report.days.length - 1])} · 北京时间</p></div>
    <div className="usage-totals">
      <div className="usage-number-row"><span>总 Tokens</span><strong title={exact(total)}>{compact(total)}</strong></div>
      <Composition scale={input + output} parts={[{ id: 'input', value: input, color: ioColors.input }, { id: 'output', value: output, color: ioColors.output }]} />
      <div className="usage-io"><span>输入 <b title={exact(input)}>{compact(input)}</b></span><span>输出 <b title={exact(output)}>{compact(output)}</b></span></div>
      {covered > 0 && <small>已记录缓存读取 <b title={exact(cached)}>{compact(cached)}</b></small>}
    </div>
    <div className="usage-cache">
      <div className="usage-inline">缓存读取占输入比例 <Info label="缓存读取比例说明" text={'缓存读取是复用已处理过的输入，仍计入输入 Tokens。\n比例按有缓存记录的输入计算。'} /></div>
      <strong>{percent(cached, covered)}</strong>
      {!covered && rows.length > 0 && <small>暂无缓存数据</small>}
    </div>
  </section>;
}

const PAGE = 20;
type Filters = { project: UsageOption | null; engine: EngineId | ''; model: UsageOption | null };
const emptyFilters: Filters = { project: null, engine: '', model: null };
const EMPTY_ROWS: AiUsageRow[] = [];

export default function AiUsagePage() {
  const [range, setRange] = useState<AiUsageDays>(30);
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ range: AiUsageDays; report?: AiUsageReport; error?: string }>();
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [grain, setGrain] = useState<'day' | 'week'>('day');
  const [selected, setSelected] = useState<{ day: string; engine: EngineId | '' }>();
  const [dimension, setDimension] = useState<'project' | 'model'>('project');
  const [detailLimit, setDetailLimit] = useState(PAGE);
  const [rankLimit, setRankLimit] = useState(PAGE);
  const gridRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const previous = document.title;
    document.title = 'AI 用量 · Relay';
    return () => { document.title = previous; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    requestJson<AiUsageReport>(`/api/admin/ai-usage?days=${range}`, { signal: controller.signal, cache: 'no-store' }).then(
      report => { if (!controller.signal.aborted) setResult({ range, report }); },
      error => { if (!controller.signal.aborted) setResult({ range, error: error instanceof Error ? error.message : 'AI 用量暂不可用' }); },
    );
    return () => controller.abort();
  }, [range, retry]);

  const current = result?.range === range ? result : undefined;
  const report = current?.report;
  const reportRows = report?.rows ?? EMPTY_ROWS;
  const project = filters.project?.value ?? '';
  const model = filters.model?.value ?? '';
  const projects = useMemo(() => usageOptions(reportRows, row => [row.projectId, row.project], filters.project), [reportRows, filters.project]);
  const scopedRows = useMemo(() => reportRows.filter(row => (!project || row.projectId === project) && (!filters.engine || row.engine === filters.engine)), [reportRows, project, filters.engine]);
  const models = useMemo(() => usageOptions(scopedRows, row => [modelKey(row.model), modelName(row.model)], filters.model), [scopedRows, filters.model]);
  const rows = useMemo(() => model ? scopedRows.filter(row => modelKey(row.model) === model) : scopedRows, [scopedRows, model]);
  const buckets = useMemo(() => buildBuckets(report?.days ?? [], rows, grain === 'week'), [report, rows, grain]);
  const ranking = useMemo(() => group(rows, row => dimension === 'project' ? row.projectId : modelKey(row.model)), [rows, dimension]);
  const peak = buckets.reduce((max, bucket, index) => bucket.total > buckets[max].total ? index : max, 0);
  const remembered = buckets.findIndex(bucket => selected && bucket.days.includes(selected.day));
  const activeIndex = remembered < 0 ? peak : remembered;
  const active = buckets[activeIndex];
  const chartEngines = usageEngines.filter(engine => !filters.engine || engine.id === filters.engine);
  const rememberedEngine = selected?.engine;
  const selectedEngine = remembered >= 0 && rememberedEngine && chartEngines.some(engine => engine.id === rememberedEngine) ? rememberedEngine : '';
  const scopeEngine = selectedEngine || filters.engine;
  const detailRows = active?.rows.filter(row => !scopeEngine || row.engine === scopeEngine) ?? EMPTY_ROWS;
  const details = group(detailRows, row => JSON.stringify([row.projectId, row.engine, row.model]));
  const detailTotal = sum(detailRows);
  const detailInput = sum(detailRows, 'input'), detailOutput = sum(detailRows, 'output');
  const detailParts = scopeEngine ? [
    { id: 'input', name: '输入', value: detailInput, color: ioColors.input },
    { id: 'output', name: '输出', value: detailOutput, color: ioColors.output },
  ] : group(detailRows, row => row.engine).map(part => ({ id: part.id, name: engineName(part.id), value: part.total, color: engineColor(part.id) }));

  function filter(key: keyof Filters, value: string) {
    if (key === 'engine') {
      const engine = usageEngines.find(item => item.id === value)?.id ?? '';
      if (engine === filters.engine) return;
      setFilters(previous => ({ ...previous, engine }));
    } else {
      if ((key === 'project' ? project : model) === value) return;
      const label = (key === 'project' ? projects : models).get(value);
      if (value && label === undefined) return;
      setFilters(previous => ({ ...previous, [key]: label === undefined ? null : { value, label } }));
    }
    track('filter');
    setDetailLimit(PAGE);
    setRankLimit(PAGE);
  }
  function pick(index: number, engine: EngineId | '') {
    if (index === activeIndex && engine === selectedEngine) return;
    track('select_day');
    setSelected({ day: buckets[index].days[0], engine });
    setDetailLimit(PAGE);
  }
  function move(event: KeyboardEvent<HTMLButtonElement>, rowIndex: number, index: number) {
    const moves: Record<string, [number, number]> = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] };
    const shift = moves[event.key];
    if (!shift) return;
    event.preventDefault();
    const nextRow = Math.max(0, Math.min(chartEngines.length, rowIndex + shift[0]));
    const nextIndex = Math.max(0, Math.min(buckets.length - 1, index + shift[1]));
    pick(nextIndex, nextRow ? chartEngines[nextRow - 1].id : '');
    gridRef.current?.querySelector<HTMLButtonElement>(`[data-cell="${nextRow}-${nextIndex}"]`)?.focus();
  }
  function chartRow(engine: EngineId | '', rowIndex: number) {
    const color = engine ? engineColor(engine) : '#1856cf';
    const name = engine ? engineName(engine) : '总量';
    const values = buckets.map(bucket => engine ? bucket.engines.get(engine) ?? 0 : bucket.total);
    const max = Math.max(0, ...values);
    return <div className={`usage-chart-row${engine ? '' : ' usage-bar-row'}`} key={engine || 'total'}>
      <span className="usage-row-label">{engine && <i style={{ backgroundColor: color }} />}{name}</span>
      {values.map((value, index) => {
        const on = index === activeIndex && engine === selectedEngine;
        const amount = max ? value / max : 0;
        const label = `${name}，${buckets[index].label}，${exact(value)} Tokens`;
        const style = { '--engine-color': color, '--heat': `${[0, 14, 30, 50, 74, 100][Math.ceil(amount * 5)]}%` } as CSSProperties;
        return <button type="button" className={`usage-cell${engine ? (value ? ' usage-heat' : '') : ' usage-bar'}`} data-cell={`${rowIndex}-${index}`} data-column={index === activeIndex} aria-pressed={on} aria-label={label} title={label} style={style} tabIndex={on ? 0 : -1} key={buckets[index].days[0]} onClick={() => pick(index, engine)} onKeyDown={event => move(event, rowIndex, index)}>
          {!engine && <i style={{ height: `${amount * 100}%` }} />}
        </button>;
      })}
    </div>;
  }
  const total = sum(rows);
  const rankingName = (id: string) => (dimension === 'project' ? projects.get(id) : models.get(id)) ?? id;

  return <div className="ai-usage-page">
    <header className="usage-mast"><div className="usage-frame"><div className="usage-mast-content"><a href="/" aria-label="Relay 首页"><RelayLogo className="h-6 w-6" /><strong>Relay</strong></a><h1>AI 用量</h1></div></div></header>
    <main className="usage-main usage-frame">
      {report?.days.length ? <Numbers report={report} rows={rows} total={total} /> : null}
      <section className="usage-panel" aria-labelledby="usage-trend">
        <div className="usage-heading"><div><h2 id="usage-trend">用量趋势</h2>{total > 0 && <p className="usage-muted">峰值 {buckets[peak].label} · <b>{compact(buckets[peak].total)} Tokens</b></p>}</div>
          <Segments label="时间粒度" value={grain} options={[[ 'day', '按日' ], [ 'week', '按周' ]]} change={next => { track('mode'); setGrain(next); setDetailLimit(PAGE); }} />
        </div>
        <div className="usage-filters">
          <Choice label="时间范围" value={String(range)} change={value => { track('range'); setRange(value === '7' ? 7 : 30); setDetailLimit(PAGE); setRankLimit(PAGE); }}><option value="30">近 30 天</option><option value="7">近 7 天</option></Choice>
          <Choice label="项目" value={project} change={value => filter('project', value)}><option value="">全部项目</option>{[...projects].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Choice>
          <Choice label="引擎" value={filters.engine} change={value => filter('engine', value)}><option value="">全部引擎</option>{usageEngines.map(engine => <option key={engine.id} value={engine.id}>{engine.label}</option>)}</Choice>
          <Choice label="模型" value={model} change={value => filter('model', value)}><option value="">全部模型</option>{[...models].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Choice>
        </div>
        {!current && <p role="status" className="usage-muted">正在读取用量记录…</p>}
        {current?.error && <div role="alert" className="usage-inline"><span>{current.error}</span><button type="button" className="usage-more" onClick={() => { track('retry'); setResult(undefined); setRetry(value => value + 1); }}>重试</button></div>}
        {report && rows.length === 0 && <p role="status" className="usage-muted">当前筛选无用量记录</p>}
        {active && rows.length > 0 && <>
          <div className="usage-chart" role="group" aria-label="总用量柱图与引擎用量热图" ref={gridRef} style={{ '--columns': buckets.length } as CSSProperties}>
            {chartRow('', 0)}
            <div className="usage-chart-row usage-axis" aria-hidden="true"><span>日期</span>{buckets.map((bucket, index) => <span key={bucket.days[0]} className={buckets.length > 10 && index % 10 !== 0 ? 'usage-minor' : ''}>{buckets.length < 11 || index % 5 === 0 ? shortDate(bucket.days[0]) : ''}</span>)}</div>
            {chartEngines.map((engine, index) => chartRow(engine.id, index + 1))}
          </div>
          <div className="usage-heading usage-map-foot">
            <div className="usage-inline usage-muted">同一引擎内，颜色越深用量越高 <Info label="趋势图和热力格说明" text={'每个引擎以自己的峰值作为最深色。\n点色块看单个引擎，点柱子看全部引擎的明细。'} /></div>
            <div className="usage-pickers"><Choice label="明细时段" value={String(activeIndex)} change={value => pick(Number(value), selectedEngine)}>{buckets.map((bucket, index) => <option value={index} key={bucket.days[0]}>{bucket.label}</option>)}</Choice>
              <Choice label="明细引擎" value={selectedEngine} change={value => pick(activeIndex, value as EngineId | '')}><option value="">全部筛选引擎</option>{chartEngines.map(engine => <option key={engine.id} value={engine.id}>{engine.label}</option>)}</Choice></div>
          </div>
          <section className="usage-details" aria-labelledby="usage-details-heading">
            <div className="usage-heading"><h2 id="usage-details-heading">选中时段明细</h2><span className="usage-muted" aria-live="polite">{active.label} · {scopeEngine ? engineName(scopeEngine) : '全部引擎'}</span></div>
            <div className="usage-detail-body">
              <div className="usage-slice"><small>总 Tokens</small><strong title={exact(detailTotal)}>{compact(detailTotal)}</strong>{detailTotal > 0 && <><small>{scopeEngine ? '输入与输出' : '按引擎构成'}</small><Composition scale={scopeEngine ? detailInput + detailOutput : detailTotal} parts={detailParts} /><ul>{detailParts.map(part => <li key={part.id}><i style={{ backgroundColor: part.color }} /><span>{part.name}</span><b>{compact(part.value)}</b></li>)}</ul></>}</div>
              <div className="usage-table-wrap"><table className="usage-table"><thead><tr><th scope="col">项目</th><th scope="col">引擎</th><th scope="col">模型</th><th scope="col">Tokens</th></tr></thead><tbody>
                {details.length === 0 && <tr><td colSpan={4}>该时段没有符合筛选的用量</td></tr>}
                {details.slice(0, detailLimit).map(detail => { const row = detail.items[0]; return <tr key={detail.id}><td><button onClick={() => filter('project', row.projectId)}>{row.project}</button></td><td><button onClick={() => filter('engine', row.engine)}>{engineName(row.engine)}</button></td><td><button onClick={() => filter('model', modelKey(row.model))}>{modelName(row.model)}</button></td><td>{exact(detail.total)}</td></tr>; })}
              </tbody></table>{details.length > detailLimit && <button type="button" className="usage-more" onClick={() => { track('paginate'); setDetailLimit(limit => limit + PAGE); }}>显示更多明细</button>}</div>
            </div>
          </section>
        </>}
      </section>
      {ranking.length > 0 && <section className="usage-panel" aria-labelledby="usage-destination">
        <div className="usage-heading"><div><div className="usage-inline"><h2 id="usage-destination">用量去向</h2><Info label="用量去向排行说明" text={'排行汇总当前筛选的整个日期范围。\n色块代表各引擎，百分比按当前筛选的总 Tokens 计算。'} /></div>
          <p className="usage-muted">整个选定区间 · {rankingName(ranking[0].id)} 用量最多，占 {percent(ranking[0].total, total)}</p></div>
          <Segments label="排行维度" value={dimension} options={[[ 'project', '项目' ], [ 'model', '模型' ]]} change={next => { track('mode'); setDimension(next); setRankLimit(PAGE); }} />
        </div>
        <div className="usage-ranking">{ranking.slice(0, rankLimit).map(entry => {
          const grouped = group(entry.items, row => row.engine);
          const parts = usageEngines.flatMap(engine => { const found = grouped.find(part => part.id === engine.id); return found ? [{ id: engine.id, color: engine.badgeColor, value: found.total }] : []; });
          return <button key={entry.id} type="button" className="usage-rank" aria-label={`筛选 ${rankingName(entry.id)}，${exact(entry.total)} Tokens，占 ${percent(entry.total, total)}。${parts.map(part => `${engineName(part.id)} ${exact(part.value)}`).join('，')}`} onClick={() => filter(dimension, entry.id)}>
            <strong>{rankingName(entry.id)}</strong><Composition parts={parts} scale={ranking[0].total} /><span>{compact(entry.total)} <small>{percent(entry.total, total)}</small></span>
          </button>;
        })}</div>
        {ranking.length > rankLimit && <button type="button" className="usage-more" onClick={() => { track('paginate'); setRankLimit(limit => limit + PAGE); }}>显示更多排行</button>}
        <div className="usage-key">{usageEngines.filter(engine => rows.some(row => row.engine === engine.id)).map(engine => <span key={engine.id}><i style={{ backgroundColor: engine.badgeColor }} />{engine.label}</span>)}</div>
      </section>}
    </main>
  </div>;
}
