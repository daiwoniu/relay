import { createHash, randomUUID } from 'node:crypto';
import { readTokenConsumption } from '../engine/token-consumption.js';
import type {
  EngineAdapter,
  EngineAvailability,
  EngineConnection,
  EngineConnectionOptions,
  EngineEvent,
  EngineTurnItem,
  EngineTurnOptions,
} from '../engine/adapter.js';
import { ENGINE_CATALOG } from '../engine/catalog.js';
import { createEngineEventEmitter, type EngineEventSource } from '../engine/events.js';
import { createUncheckedEngineHealth, type EngineLocalHealth } from '../engine/health.js';
import { validateEngineConcurrencyResource, type EngineConcurrencyContext } from '../engine/concurrency/types.js';
import type { EngineModelCatalog } from '../engine/models/types.js';
import type { EngineInteractionAdapter } from '../engine/facets.js';
import { defineNormalizedInteraction, type InteractionAction, type NormalizedInteractionKind } from '../engine/interactions.js';
import { ZcodeStdioTransport, resolveZcodeAppServerEntry } from './transport.js';
import { zcodeProcessManager } from './process-manager.js';
import { mapZcodeError, ZcodePromptStalledError } from './errors.js';
import { isZcodeInteractionMethod, ZCODE_USER_INPUT_METHOD, zcodeHostResponse } from './reverse-requests.js';

const DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS = 10_000;
export const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 20 * 60_000;

/**
 * 服务器反向请求按 transport 实例去重:同工作区多个会话共享进程时,每条反向请求
 * 只由第一个看到的连接应答一次,避免向 app-server 重复回包。
 */
const answeredServerRequests = new WeakMap<object, Set<string | number>>();
const retiredTransports = new WeakSet<object>();
const connectionCounts = new WeakMap<object, number>();

type RecordValue = Record<string, any>;
type ZcodeUsage = Extract<EngineEvent, { type: 'token_usage' }>['usage'];

/** Relay 的会话级许可不能映射到 ZCode 的持久项目权限。 */
const PERMISSION_ACTIONS: Record<string, InteractionAction> = {
  allow_once: 'accept_once',
  deny: 'decline',
};

function toolNameFromPermission(params: RecordValue): string | undefined {
  return typeof params.toolName === 'string' ? params.toolName : undefined;
}

function interactionKind(params: RecordValue): NormalizedInteractionKind {
  const toolName = toolNameFromPermission(params);
  const input = params.input && typeof params.input === 'object' ? params.input as RecordValue : {};
  if (typeof input.command === 'string' || toolName && /^(?:bash|shell|terminal|execute|command|printf)$/i.test(toolName)) return 'command';
  if (typeof input.file_path === 'string' || typeof input.path === 'string' || toolName && /^(?:write|edit|multiedit|applypatch|notebookedit)$/i.test(toolName)) return 'file';
  return 'permissions';
}

function zcodeQuestions(params: RecordValue) {
  const questions = Array.isArray(params.questions) ? params.questions : [];
  const mcpElicitation = params.schema?.interaction === 'mcp_elicitation';
  const schema = mcpElicitation ? params.schema.requestedSchema : undefined;
  // ZCode sends questions in the order of the supported schema properties.
  const fields = Object.entries(schema?.properties ?? {}).flatMap(([name, field]) => {
    if (!field || typeof field !== 'object' || Array.isArray(field)) return [];
    const { type, enum: choices } = field as RecordValue;
    return Array.isArray(choices) || ['string', 'boolean', 'number', 'integer'].includes(type) ? [name] : [];
  });
  const required = new Set(Array.isArray(schema?.required) ? schema.required : []);
  return questions.flatMap((question: RecordValue, index: number) => {
    if (typeof question?.question !== 'string') return [];
    const options = (Array.isArray(question.options) ? question.options : []).flatMap((option: RecordValue) => {
      if (typeof option?.label !== 'string') return [];
      if (mcpElicitation && option.value === '__zcode_free_text__') return [];
      return [{
        label: option.label,
        value: typeof option.value === 'string' ? option.value : option.label,
        description: typeof option.description === 'string' ? option.description : undefined,
      }];
    });
    return [{
      id: `answer_${index}`,
      question: question.question,
      header: typeof question.header === 'string' ? question.header : undefined,
      options,
      multiSelect: question.multiSelect === true,
      isOther: !mcpElicitation,
      required: fields[index] === undefined || required.has(fields[index]),
    }];
  });
}

export const zcodeInteractionAdapter: EngineInteractionAdapter = {
  normalize(request) {
    if (request.method === 'interaction/requestPermission') {
      const params = request.params as RecordValue;
      const kind = interactionKind(params);
      const title = kind === 'command'
        ? '需要授权执行命令'
        : kind === 'file'
          ? '需要授权修改文件'
          : '需要授权使用工具';
      const options = Array.isArray(params.options) ? params.options : [];
      const availableActions = [...new Set(options.flatMap((option: RecordValue) => {
        const action = typeof option?.kind === 'string' ? PERMISSION_ACTIONS[option.kind] : undefined;
        return action ? [action] : [];
      })), 'cancel' as const] as InteractionAction[];
      const input = params.input && typeof params.input === 'object' ? params.input : {};
      // 文件路径同时映射到白名单内的 path 字段：rawInput 不在 presenter 详情白名单里，
      // 只放 rawInput 会让文件授权卡片没有任何可展示详情。
      const filePath = typeof input.file_path === 'string' ? input.file_path
        : typeof input.path === 'string' ? input.path : undefined;
      return defineNormalizedInteraction({
        requestId: request.requestId,
        kind,
        snapshot: {
          title,
          toolName: toolNameFromPermission(params),
          reason: typeof params.reason === 'string' ? params.reason : undefined,
          command: typeof input.command === 'string' ? input.command : undefined,
          ...(filePath ? { path: filePath } : {}),
          rawInput: Object.fromEntries(Object.entries(input).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))),
          availableDecisions: availableActions.map((action) => action === 'accept_once' ? 'accept' : action),
        },
        availableActions,
      });
    }
    if (request.method === ZCODE_USER_INPUT_METHOD) {
      const params = request.params as RecordValue;
      return defineNormalizedInteraction({
        requestId: request.requestId,
        kind: 'user_input',
        snapshot: {
          title: params.schema?.interaction === 'plan_approval' ? '请确认 ZCode 实施计划' : 'ZCode 需要你的回答',
          message: typeof params.prompt === 'string' ? params.prompt : undefined,
          questions: zcodeQuestions(params),
        },
        availableActions: ['submit', 'cancel'],
      });
    }
    if (request.method === 'session/request_user_input') {
      return defineNormalizedInteraction({
        requestId: request.requestId,
        kind: 'user_input',
        snapshot: { ...(request.params as RecordValue), title: '引擎需要你的回答' },
        availableActions: ['submit', 'cancel'],
      });
    }
    return defineNormalizedInteraction({
      requestId: request.requestId,
      kind: 'unknown',
      snapshot: { title: '需要处理客户端请求' },
      availableActions: [],
    });
  },
  buildResponse(request, command) {
    if (request.method === 'interaction/requestPermission') {
      const params = request.params as RecordValue;
      const options = Array.isArray(params.options) ? params.options : [];
      if (command.action === 'cancel') return { decision: 'deny' };
      if (command.action === 'accept_for_session') throw new Error('Relay 中的 ZCode 仅支持单次授权');
      const accepting = command.action === 'accept_once';
      const decision = accepting ? 'allow' : 'deny';
      const selected = options.find((option: RecordValue) => option?.kind === (accepting ? 'allow_once' : 'deny'));
      if (accepting && selected?.response?.decision !== 'allow') throw new Error('ZCode 未提供单次授权选项');
      const reason = (accepting || command.action === 'decline') ? selected?.response?.reason : undefined;
      return { decision, ...(typeof reason === 'string' ? { reason } : {}) };
    }
    if (request.method === ZCODE_USER_INPUT_METHOD) {
      if (command.action === 'cancel') return { action: 'cancel' };
      if (command.action !== 'submit') throw new Error('该输入决定当前不可用');
      const content = Object.fromEntries(zcodeQuestions(request.params).flatMap(({ id, multiSelect, required }) => {
        const values = command.answers?.[id]?.map((value) => value.trim()).filter(Boolean) ?? [];
        if (values.length === 0) {
          if (required) throw new Error('请填写 ZCode 的必答问题');
          return [];
        }
        return [[id, multiSelect ? values : values[0]]];
      }));
      return { action: 'accept', content };
    }
    if (request.method === 'session/request_user_input') {
      if (command.action === 'cancel') return {};
      if (command.action !== 'submit') throw new Error('该输入决定当前不可用');
      return { answers: command.answers || {} };
    }
    throw new Error(`暂不支持处理 ZCode 请求：${request.method}`);
  },
};

/** session/create(resume) result 的 settings.model.available → 统一模型目录。 */
export function parseZcodeModelCatalog(result: RecordValue, engineId = 'zcode' as const): EngineModelCatalog {
  const available = Array.isArray(result?.settings?.model?.available) ? result.settings.model.available : [];
  const models = available.flatMap((entry: RecordValue) => {
    const modelId = typeof entry?.ref?.modelId === 'string' ? entry.ref.modelId : null;
    const label = typeof entry?.label === 'string' && entry.label.trim() ? entry.label : modelId;
    if (!modelId || !label) return [];
    const levels = Array.isArray(entry?.reasoning?.levels)
      ? entry.reasoning.levels.flatMap((level: RecordValue) => (
        typeof level?.value === 'string' && typeof level?.label === 'string'
          ? [{ id: level.value, label: level.label }]
          : []
      ))
      : [];
    const defaultLevel = typeof entry?.reasoning?.defaultLevel === 'string' ? entry.reasoning.defaultLevel : undefined;
    const contextWindow = Number.isFinite(Number(entry?.contextWindow)) ? Number(entry.contextWindow) : undefined;
    const supportsImage = entry?.properties?.inputFormat?.supportsImage === true;
    return [{
      id: modelId,
      displayName: label,
      isDefault: entry?.ref?.modelId === result?.settings?.model?.current?.modelId,
      inputModalities: supportsImage ? ['text', 'image'] as const : ['text'] as const,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      reasoning: {
        supported: levels.length > 0,
        scope: 'session' as const,
        ...(defaultLevel && levels.some((level: { id: string }) => level.id === defaultLevel) ? { defaultOptionId: defaultLevel } : {}),
        options: levels,
      },
    }];
  });
  return { engineId, fetchedAt: Date.now(), stale: false, models };
}

function stableId(sessionId: string, kind: string, sequence: number): string {
  return `zcode:${createHash('sha256').update(`${sessionId}:${kind}:${sequence}`).digest('hex').slice(0, 20)}`;
}

/**
 * ZCode 的任务计划由 TodoWrite 工具承载（无独立 plan 事件）:input.todos / result.content
 * 都是 {content, status, priority} 数组。解析为统一 plan 快照，供前端计划卡片消费;
 * status 与 codex 对齐（pending/in_progress/completed），未知值丢弃。
 */
export function parseZcodeTodoPlan(value: unknown): Array<{ step: string; status: string }> | null {
  const todos = Array.isArray(value) ? value : null;
  if (!todos) return null;
  const plan = todos.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const record = entry as RecordValue;
    if (typeof record.content !== 'string' || !record.content.trim()) return [];
    const status = record.status === 'completed' ? 'completed' : record.status === 'in_progress' ? 'in_progress' : 'pending';
    return [{ step: record.content.trim(), status }];
  });
  return plan.length > 0 ? plan : [];
}

interface ActiveZcodePrompt {
  turnId: string;
  sendRequestId?: string | number;
  providerTurnId?: string;
  finalContent: string;
  processContent: string;
  cancelRequested: boolean;
  started: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  promise: Promise<void>;
}

export interface ZcodeAdapterOptions {
  getAvailability?: () => EngineAvailability;
  requestTimeoutMs?: number;
  cancelConfirmationTimeoutMs?: number;
  promptIdleTimeoutMs?: number;
  diagnostic?: (message: string) => void;
  inspectLocalHealth?: () => Promise<EngineLocalHealth>;
  listModels?: () => Promise<EngineModelCatalog>;
  manager?: typeof zcodeProcessManager;
}

export class ZcodeAdapter implements EngineAdapter {
  readonly id = 'zcode' as const;
  readonly descriptor = ENGINE_CATALOG.zcode;
  private readonly getCurrentAvailability: () => EngineAvailability;
  private readonly requestTimeoutMs: number;
  private readonly cancelConfirmationTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number;
  private readonly diagnostic: (message: string) => void;
  private readonly listModelsImpl: () => Promise<EngineModelCatalog>;
  private readonly manager: typeof zcodeProcessManager;
  private cachedCatalog: EngineModelCatalog | null = null;
  private discoveryInFlight: Promise<EngineModelCatalog> | null = null;
  private modelProviders = new Map<string, string>();
  readonly health;
  readonly concurrency = {
    resolveResource: (_context: EngineConcurrencyContext) => validateEngineConcurrencyResource({
      resourceKey: 'zcode:default',
      providerKey: null,
      label: this.descriptor.label,
      defaultMaxActiveTurns: 4,
    }),
  };
  readonly interactions = zcodeInteractionAdapter;
  // 恢复快照协议未实现：resume 声明会让重启后的会话永久停留在"恢复中"
  // （zcode adapter 不产生 recovery_snapshot，runtime 无超时兜底）。
  // 在补齐恢复协议前按 codebuddy/opencode 口径声明 interrupt，重启即明确收尾。
  readonly recovery = { restartMode: 'interrupt' as const };

  constructor(options: ZcodeAdapterOptions = {}) {
    this.manager = options.manager ?? zcodeProcessManager;
    this.getCurrentAvailability = options.getAvailability ?? (() => {
      const installed = resolveZcodeAppServerEntry() !== null;
      return installed
        ? { available: true, code: 'AVAILABLE' }
        : { available: false, code: 'ZCODE_NOT_INSTALLED', message: '未检测到 ZCode 桌面应用' };
    });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.cancelConfirmationTimeoutMs = options.cancelConfirmationTimeoutMs ?? DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS;
    this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
    this.diagnostic = options.diagnostic ?? (() => undefined);
    this.listModelsImpl = options.listModels ?? (async () => {
      if (this.cachedCatalog) return this.cachedCatalog;
      return this.discoverCatalog();
    });
    this.health = {
      inspectLocal: options.inspectLocalHealth ?? (async () => {
        const availability = this.getCurrentAvailability();
        return createUncheckedEngineHealth({
          engineId: this.id,
          available: availability.available,
          code: availability.code,
          message: availability.message || (availability.available ? 'ZCode 可用' : '未检测到 ZCode 桌面应用'),
          process: 'on_demand',
        });
      }),
    };
  }

  readonly availability = { getCurrent: () => this.getCurrentAvailability() };
  readonly diagnostics = { classify: mapZcodeError };
  readonly runtime = { connect: (options: EngineConnectionOptions) => this.connect(options) };
  readonly models = { listModels: () => this.listModelsImpl() };
  readonly sessions = { forkSession: (externalSessionId: string, cwd: string, target: { kind: 'latest' } | { kind: 'turn'; turnIndex: number },mayDispatch?:()=>Promise<boolean>) => this.forkSession(externalSessionId, cwd, target,mayDispatch) };

  /**
   * session/fork 建立继承历史的新会话:latest 取引擎最新检查点,turn 按第 N 轮 user 输入
   * 锚定该轮 assistant 回复。子会话由 ZCode 持久化,Relay 只返回其外部 ID。
   */
  private async forkSession(externalSessionId: string, cwd: string, target: { kind: 'latest' } | { kind: 'turn'; turnIndex: number },mayDispatch?:()=>Promise<boolean>): Promise<{ forkedSessionId: string; targetMessageId?: string }> {
    const transport = this.manager.createDiscoveryTransport(cwd);
    let requestId = 0;
    const pending = new Map<string, {
      resolve: (value: RecordValue) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout> | null;
    }>();
    const request = (method: string, params: RecordValue, timeoutMs = 30_000): Promise<RecordValue> => {
      const id = `zfk-${++requestId}`;
      return new Promise<RecordValue>((resolve, reject) => {
        const timer = timeoutMs > 0 ? setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} 请求超时（${timeoutMs}ms）`));
        }, timeoutMs) : null;
        timer?.unref?.();
        pending.set(id, { resolve, reject, timer });
        try {
          transport.send({ id, method, params });
        } catch (error) {
          if (timer) clearTimeout(timer);
          pending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };
    const offMessage = transport.onMessage((message) => {
      // 同 discoverCatalog:session/fork 期间 app-server 可能发反向请求,必须应答。
      if (message.method && message.id !== undefined && message.id !== null) {
        try {
          transport.send(zcodeHostResponse(message.id, message.method, (message.params ?? {}) as RecordValue));
        } catch {}
        return;
      }
      if (message.id === undefined || message.id === null) return;
      const key = String(message.id);
      const entry = pending.get(key);
      if (!entry) return;
      if (entry.timer) clearTimeout(entry.timer);
      pending.delete(key);
      if (message.error) {
        const text = typeof message.error.message === 'string' ? message.error.message : 'ZCode 请求失败';
        entry.reject(Object.assign(new Error(text), { rpcCode: message.error.code }));
      } else {
        entry.resolve((message.result ?? {}) as RecordValue);
      }
    });
    const waitForOpen = () => new Promise<void>((resolve, reject) => {
      if (transport.state === 'open') return resolve();
      const offOpen = transport.onOpen(() => { cleanup(); resolve(); });
      const offError = transport.onError((error) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error))); });
      const offClose = transport.onClose(() => { cleanup(); reject(new Error('ZCode fork 传输已关闭')); });
      const cleanup = () => { offOpen(); offError(); offClose(); };
    });
    try {
      await waitForOpen();
      if(mayDispatch&&!await mayDispatch())throw new Error('FORK_AUTHORITY_CHANGED');
      const result = await request('session/fork', {
        sessionId: externalSessionId,
        target: target.kind === 'latest'
          ? { kind: 'latestCheckpoint' }
          : { kind: 'turn', turnIndex: target.turnIndex },
      }, 60_000);
      const forkedSessionId = typeof result?.forkedSessionId === 'string' ? result.forkedSessionId : null;
      if (!forkedSessionId) throw new Error('ZCode 未返回 forkedSessionId');
      return {
        forkedSessionId,
        ...(typeof result?.targetMessageId === 'string' ? { targetMessageId: result.targetMessageId } : {}),
      };
    } finally {
      offMessage();
      for (const [, entry] of pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error('ZCode fork 已取消'));
      }
      pending.clear();
      await transport.closeAndWait(true);
    }
  }

  /** 供 adapter 内部缓存 create/resume 观察到的模型目录。 */
  private captureCatalog(catalog: EngineModelCatalog): void {
    if (catalog.models.length > 0) this.cachedCatalog = catalog;
  }

  /** 上游 provider 可能对模型强制要求显式推理等级;偏好为空时以模型目录默认等级兜底。 */
  private defaultReasoningFor(modelId: string | null): string | null {
    if (!modelId) return null;
    const model = this.cachedCatalog?.models.find((candidate) => candidate.id === modelId);
    return model?.reasoning.defaultOptionId ?? null;
  }

  /**
   * 模型目录尚未被会话观察时主动探测：启动一个独立 app-server 传输(不绑定全局单进程
   * entry，避免污染真实会话的工作区绑定与空闲回收)，session/create 拿 settings.model.available
   * 并缓存，使「选择引擎」即可加载模型，不必等首条消息。对齐 opencode discoverOpenCodeModels
   * 的独立传输 + finally 清理 + 单飞模式。
   */
  private async discoverCatalog(cwd: string = process.cwd()): Promise<EngineModelCatalog> {
    if (this.discoveryInFlight) return this.discoveryInFlight;
    this.discoveryInFlight = (async () => {
      const transport = this.manager.createDiscoveryTransport(cwd);
      let requestId = 0;
      const pending = new Map<string, {
        resolve: (value: RecordValue) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout> | null;
      }>();
      const request = (method: string, params: RecordValue, timeoutMs = 30_000): Promise<RecordValue> => {
        const id = `zmd-${++requestId}`;
        return new Promise<RecordValue>((resolve, reject) => {
          const timer = timeoutMs > 0 ? setTimeout(() => {
            pending.delete(id);
            reject(new Error(`${method} 请求超时（${timeoutMs}ms）`));
          }, timeoutMs) : null;
          timer?.unref?.();
          pending.set(id, { resolve, reject, timer });
          try {
            transport.send({ id, method, params });
          } catch (error) {
            if (timer) clearTimeout(timer);
            pending.delete(id);
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      };
      const offMessage = transport.onMessage((message) => {
        // app-server 在 session/create 期间会发反向请求;不应答(如 session/requestRuntimePreferences)
        // 会让它等引擎应答直到超时,create 永不返回,前端模型列表卡在加载中。
        if (message.method && message.id !== undefined && message.id !== null) {
          try {
            transport.send(zcodeHostResponse(message.id, message.method, (message.params ?? {}) as RecordValue));
          } catch {}
          return;
        }
        if (message.id === undefined || message.id === null) return;
        const key = String(message.id);
        const entry = pending.get(key);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        pending.delete(key);
        if (message.error) {
          const text = typeof message.error.message === 'string' ? message.error.message : 'ZCode 请求失败';
          entry.reject(Object.assign(new Error(text), { rpcCode: message.error.code }));
        } else {
          entry.resolve((message.result ?? {}) as RecordValue);
        }
      });
      const waitForOpen = () => new Promise<void>((resolve, reject) => {
        if (transport.state === 'open') return resolve();
        const offOpen = transport.onOpen(() => { cleanup(); resolve(); });
        const offError = transport.onError((error) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error))); });
        const offClose = transport.onClose(() => { cleanup(); reject(new Error('ZCode 模型发现传输已关闭')); });
        const cleanup = () => { offOpen(); offError(); offClose(); };
      });
      try {
        await waitForOpen();
        const result = await request('session/create', {
          workspace: { workspacePath: cwd, workspaceKey: cwd },
          mode: 'build',
        });
        const catalog = parseZcodeModelCatalog(result);
        this.captureCatalog(catalog);
        return catalog;
      } finally {
        offMessage();
        for (const [, entry] of pending) {
          if (entry.timer) clearTimeout(entry.timer);
          entry.reject(new Error('ZCode 模型发现已取消'));
        }
        pending.clear();
        void transport.closeAndWait(true).catch(() => undefined);
      }
    })()
      .then((catalog) => { this.discoveryInFlight = null; return catalog; }, (error) => { this.discoveryInFlight = null; throw error; });
    return this.discoveryInFlight;
  }

  private connect(options: EngineConnectionOptions): EngineConnection {
    if (!options.cwd) throw new Error('ZCode 会话缺少项目目录');
    let closed = false;
    let sequence = 0;
    let externalSessionId = options.externalSessionId;
    let readyPromise: Promise<void>;
    let activePrompt: ActiveZcodePrompt | null = null;
    let detached = false;
    let sessionCatalog: EngineModelCatalog | undefined;
    const recentCompletedNotices = new Set<string>();
    const rememberCompletion = (identity: string) => {
      recentCompletedNotices.add(identity);
      if (recentCompletedNotices.size > 128) recentCompletedNotices.delete(recentCompletedNotices.values().next().value!);
    };
    let currentModelId: string | null = null;
    let currentReasoningLevel: string | null = null;
    /** turn.completed 不带 contextWindow;从 create/resume result 与 session.updated 事件跟踪。 */
    let lastObservedContextWindow: number | null = null;
    /**
     * ZCode 自动压缩对 app-server 客户端零协议事件(仅内部日志),唯一可见信号是
     * 上下文占用(totalTokens)骤降。跟踪最近观测值,骤降超阈值判定发生了一次压缩。
     * 压缩通知需要幂等身份(threadId+turnId)供服务端去重计数,压缩标识用观测 token 数锚定。
     */
    let lastContextTokens: number | null = null;
    /** 最后一步模型请求的单步用量(session.updated);turn.completed 的 usage 是回合累计计费口径。 */
    let lastStepUsage: { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number } | null = null;
    const pendingRequests = new Map<string | number, {
      resolve: (value: RecordValue) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout> | null;
    }>();

    const emitEnvelope = createEngineEventEmitter({ engineId: this.id, emit: options.onEvent });
    const emit = (event: EngineEvent, source: EngineEventSource = 'realtime', eventId?: string) => {
      if (closed) return;
      emitEnvelope(event, {
        source,
        ...(eventId ? { eventId } : {}),
        ...(externalSessionId ? { externalSessionId } : {}),
        ...('turnId' in event && typeof event.turnId === 'string' ? { externalTurnId: event.turnId } : {}),
      });
    };
    const emitError = (error: unknown, source: EngineEventSource = 'realtime') => {
      emit({ type: 'error', diagnostic: mapZcodeError(error) }, source);
    };

    let transport = this.manager.acquire(options.sessionId, options.cwd);
    connectionCounts.set(transport, (connectionCounts.get(transport) ?? 0) + 1);
    const touchProcess = () => this.manager.touch(options.cwd);

    const request = (method: string, params: RecordValue, timeoutMs: number = this.requestTimeoutMs): Promise<RecordValue> => {
      // id 由 transport 进程级发号:多会话共享进程时 id 全进程唯一,应答不会命中其他连接的 pending 表。
      const id = transport.nextRequestId();
      if (method === 'session/send' && activePrompt) activePrompt.sendRequestId = id;
      const effectiveTimeout = timeoutMs > 0 ? timeoutMs : null;
      return new Promise<RecordValue>((resolve, reject) => {
        const timer = effectiveTimeout === null ? null : setTimeout(() => {
          pendingRequests.delete(id);
          reject(new Error(`${method} 请求超时（${effectiveTimeout}ms）`));
        }, effectiveTimeout);
        timer?.unref?.();
        pendingRequests.set(id, { resolve, reject, timer });
        try {
          transport.send({ id, method, params });
        } catch (error) {
          if (timer) clearTimeout(timer);
          pendingRequests.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };

    const announcedInteractions = new Map<string, { id: string | number; settled: boolean }>();
    const finishPrompt = (prompt: ActiveZcodePrompt) => {
      if (activePrompt !== prompt) return;
      activePrompt = null;
      if (prompt.idleTimer) clearTimeout(prompt.idleTimer);
      announcedInteractions.clear();
      if (prompt.sendRequestId !== undefined) {
        const pending = pendingRequests.get(prompt.sendRequestId);
        pendingRequests.delete(prompt.sendRequestId);
        // A terminal notification can precede the send receipt. Ignore any late acknowledgement.
        pending?.resolve({});
      }
      if (prompt.providerTurnId) rememberCompletion(JSON.stringify(['turn', prompt.providerTurnId]));
    };
    const refreshPromptActivity = () => {
      const prompt = activePrompt;
      if (!prompt?.started) return;
      if (prompt.idleTimer) clearTimeout(prompt.idleTimer);
      prompt.idleTimer = setTimeout(() => {
        if (closed || activePrompt !== prompt) return;
        finishPrompt(prompt);
        if (!prompt.cancelRequested) {
          void request('session/stop', { sessionId: externalSessionId }, this.cancelConfirmationTimeoutMs).catch(() => {});
        }
        emitError(new ZcodePromptStalledError(this.promptIdleTimeoutMs));
        closeConnection(true);
      }, this.promptIdleTimeoutMs);
      prompt.idleTimer.unref?.();
    };

    const onTransportMessage: Parameters<ZcodeStdioTransport['onMessage']>[0] = (message) => {
      if (message.method && message.id !== undefined && message.id !== null) {
        // 反向交互交给会话，宿主请求直接按协议应答。
        // 共享进程的多个连接都会收到广播,只有第一个看到的连接应答并去重。
        // 授权/用户输入类反向请求 params 带 sessionId(实测 fixtures):与本连接会话
        // 不符时直接跳过,由会话归属连接认领,修复授权卡片串到无关会话。
        const messageParams = message.params && typeof message.params === 'object' ? message.params as RecordValue : {};
        const messageSessionId = typeof messageParams.sessionId === 'string' ? messageParams.sessionId : undefined;
        if (messageSessionId && externalSessionId && messageSessionId !== externalSessionId) return;
        // 连接就绪前无法判定会话归属:带 sessionId 的授权/用户输入请求不应答、不去重,
        // 留给归属连接处理;提前去重会让未就绪连接吞掉请求,归属连接永远无法认领。
        const interactive = isZcodeInteractionMethod(message.method);
        if (!externalSessionId && messageSessionId && interactive) return;
        let answered = answeredServerRequests.get(transport as unknown as object);
        if (!answered) {
          answered = new Set();
          answeredServerRequests.set(transport as unknown as object, answered);
        }
        if (answered.has(message.id)) return;
        answered.add(message.id);
        // 旧传输即使只剩一个会话，也可能收到已退出会话的迟到请求。
        const ambiguous = !messageSessionId && (connectionCounts.get(transport) !== 1 || retiredTransports.has(transport));
        if (interactive && (detached || ambiguous || activePrompt?.cancelRequested)) {
          transport.send({ id: message.id, error: { code: -32602, message: 'ZCode 交互缺少明确的活动会话归属' } });
          return;
        }
        touchProcess();
        if (messageSessionId || interactive) refreshPromptActivity();
        if (interactive) {
          const logicalId = typeof messageParams.requestId === 'string' ? messageParams.requestId : undefined;
          const key = logicalId ? `interaction:${logicalId}` : `wire:${typeof message.id}:${message.id}`;
          if (announcedInteractions.has(key)) return;
          announcedInteractions.set(key, { id: message.id, settled: false });
          emit({
            type: 'server_request',
            requestId: message.id,
            method: message.method,
            params: messageParams,
          }, 'realtime', typeof message.id === 'string' ? message.id : undefined);
          return;
        }
        const response = zcodeHostResponse(message.id, message.method, messageParams);
        transport.send(response);
        if (messageSessionId && messageSessionId === externalSessionId) {
          if (message.method === 'interaction/requestProviderRuntimeHeaders') {
            emit({ type: 'system_notice', noticeType: 'warning', title: 'ZCode 模型认证暂不可用',
              message: '当前模型请求需要 ZCode 桌面端提供运行时认证。' });
          } else if (response.error?.code === -32601) {
            emit({ type: 'system_notice', noticeType: 'warning', title: 'ZCode 请求不受支持', message: message.method });
          }
        }
        return;
      }
      if (message.id !== undefined && message.id !== null) {
        const entry = pendingRequests.get(message.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        pendingRequests.delete(message.id);
        if (message.error) {
          const errorText = typeof message.error.message === 'string' ? message.error.message : 'ZCode 请求失败';
          entry.reject(Object.assign(new Error(errorText), { rpcCode: message.error.code }));
        } else {
          entry.resolve((message.result ?? {}) as RecordValue);
        }
        return;
      }
      if (message.method === 'session/event') {
        handleEvent(message.params as RecordValue);
      }
    };

    const handleEvent = (params: RecordValue) => {
      if (!params || params.sessionId !== externalSessionId) return;
      const type = typeof params.type === 'string' ? params.type : '';
      const payload = params.payload && typeof params.payload === 'object' ? params.payload as RecordValue : {};
      const turnId = typeof params.turnId === 'string' ? params.turnId : undefined;
      const eventId = typeof params.eventId === 'string' ? params.eventId : undefined;
      const identity = turnId ? JSON.stringify(['turn', turnId]) : eventId ? JSON.stringify(['event', eventId]) : undefined;
      if (identity && recentCompletedNotices.has(identity)) return;

      if (turnId && activePrompt?.providerTurnId && activePrompt.providerTurnId !== turnId) return;
      if (turnId && activePrompt?.started && (type === 'turn.started' || type === 'model.streaming')) {
        activePrompt.providerTurnId = turnId;
      }
      const completionIdentity = type === 'turn.completed' && identity
        ? createHash('sha256').update(identity).digest('hex') : undefined;
      // Remember subscription replays before a prompt starts, so delayed copies cannot settle a later prompt.
      if (type === 'turn.completed' && identity) rememberCompletion(identity);
      // Subscribe/resume may replay old events while a new prompt is still being prepared.
      if(activePrompt&&!activePrompt.started&&['session.updated','model.streaming','tool.updated','turn.completed'].includes(type))return;
      touchProcess();
      refreshPromptActivity();
      // session.updated(模型每步流结束)携带权威 contextWindow 与单步上下文占用,供终态
      // token_usage 投影与压缩检测。占用较上次观测骤降过半(且上次至少 5 万 token,排除正常
      // 波动)判定 ZCode 在后台自动压缩了一次上下文,投影 context_compaction 通知驱动前端计数。
      if (type === 'session.updated') {
        if (Number.isFinite(Number(payload.contextWindow)) && Number(payload.contextWindow) > 0) {
          lastObservedContextWindow = Number(payload.contextWindow);
        }
        const stepUsage = payload.usage && typeof payload.usage === 'object' ? payload.usage as RecordValue : {};
        const observed = Number(stepUsage.totalTokens);
        if (Number.isFinite(observed) && observed > 0) {
          if (lastContextTokens !== null && observed < lastContextTokens * 0.5 && lastContextTokens >= 50_000) {
            emit({
              type: 'system_notice',
              noticeType: 'context_compaction',
              title: '已整理上下文',
              message: `ZCode 已自动压缩较早的上下文（${Math.round(lastContextTokens).toLocaleString()} → ${Math.round(observed).toLocaleString()} Tokens）。`,
              contextCompaction: {
                threadId: externalSessionId!,
                turnId: `zcode-compact:${Math.round(lastContextTokens)}->${Math.round(observed)}`,
              },
            }, 'realtime', eventId);
          }
          lastContextTokens = observed;
          // 记录最后一步的单步用量,终态投影用真实上下文占用而非回合累计。
          lastStepUsage = {
            inputTokens: Number(stepUsage.inputTokens ?? 0),
            cachedInputTokens: Number(stepUsage.cacheReadTokens ?? 0),
            outputTokens: Number(stepUsage.outputTokens ?? 0),
            reasoningOutputTokens: Number(stepUsage.reasoningTokens ?? 0),
          };
        }
      }
      if (type === 'model.streaming') {
        const kind = typeof payload.kind === 'string' ? payload.kind : '';
        const assistantMessageId = typeof payload.assistantMessageId === 'string' ? payload.assistantMessageId : stableId(options.sessionId, 'msg', ++sequence);
        if (kind === 'text_delta' && typeof payload.delta === 'string' && payload.delta) {
          const prompt = activePrompt;
          if (!prompt?.started) return;
          prompt.finalContent += payload.delta;
          emit({ type: 'delta', itemId: assistantMessageId, content: payload.delta, phase: 'final_answer' }, 'realtime', eventId);
          return;
        }
        if (kind === 'reasoning_delta' && typeof payload.delta === 'string' && payload.delta) {
          const prompt = activePrompt;
          if (!prompt?.started) return;
          prompt.processContent += payload.delta;
          emit({ type: 'delta', itemId: `${assistantMessageId}:commentary`, content: payload.delta, phase: 'commentary' }, 'realtime', eventId);
          return;
        }
        if (kind === 'tool_call') {
          const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : stableId(options.sessionId, 'tool', ++sequence);
          const toolName = typeof payload.toolName === 'string' ? payload.toolName : undefined;
          // TodoWrite 承载任务计划:映射为统一 plan item(与 codex turn/plan/updated 同型),工具卡本身不重复展示。
          if (toolName && /^(?:todo_?write|todowrite)$/i.test(toolName)) {
            const plan = parseZcodeTodoPlan(payload.input && typeof payload.input === 'object' ? (payload.input as RecordValue).todos : undefined);
            if (plan) {
              emit({
                type: 'item_complete',
                item: { id: `relay-plan:${toolCallId}`, type: 'plan', status: 'completed', plan },
              }, 'realtime', eventId);
              return;
            }
          }
          const item: EngineTurnItem = {
            id: toolCallId,
            type: 'dynamicToolCall',
            status: 'in_progress',
            details: {
              title: toolName,
              toolName,
              input: payload.input && typeof payload.input === 'object' ? payload.input : undefined,
            },
          };
          emit({ type: 'item_start', item }, 'realtime', eventId);
          return;
        }
        return;
      }
      if (type === 'tool.updated') {
        const kind = typeof payload.kind === 'string' ? payload.kind : '';
        const toolCallId = typeof payload.toolCallId === 'string' ? payload.toolCallId : stableId(options.sessionId, 'tool', ++sequence);
        const toolName = typeof payload.toolName === 'string' ? payload.toolName : undefined;
        if (kind === 'scheduled' || kind === 'started') {
          if (toolName && /^(?:todo_?write|todowrite)$/i.test(toolName)) return;
          const item: EngineTurnItem = {
            id: toolCallId,
            type: 'dynamicToolCall',
            status: 'in_progress',
            details: { toolName },
          };
          emit({ type: 'item_start', item }, 'realtime', eventId);
          return;
        }
        if (kind === 'result') {
          const result = payload.result && typeof payload.result === 'object' ? payload.result as RecordValue : {};
          if (toolName && /^(?:todo_?write|todowrite)$/i.test(toolName)) {
            // result.content 是 {oldTodos, todos, summary} 的 JSON 字符串;取最新 todos 投影计划卡片。
            let todos: unknown = undefined;
            if (typeof result.content === 'string') {
              try { todos = JSON.parse(result.content)?.todos; } catch {}
            } else if (result.content && typeof result.content === 'object') {
              todos = (result.content as RecordValue).todos;
            }
            const plan = parseZcodeTodoPlan(todos);
            if (plan) {
              emit({
                type: 'item_complete',
                item: { id: `relay-plan:${toolCallId}`, type: 'plan', status: 'completed', plan },
              }, 'realtime', eventId);
              return;
            }
          }
          const item: EngineTurnItem = {
            id: toolCallId,
            type: 'dynamicToolCall',
            status: 'completed',
            details: {
              toolName,
              output: typeof result.content === 'string' ? result.content : undefined,
              success: result.success !== false,
            },
          };
          emit({ type: 'item_complete', item }, 'realtime', eventId);
          return;
        }
        if (kind === 'tool_error') {
          if (toolName && /^(?:todo_?write|todowrite)$/i.test(toolName)) return;
          const item: EngineTurnItem = {
            id: toolCallId,
            type: 'dynamicToolCall',
            status: 'completed',
            details: {
              toolName,
              success: false,
            },
          };
          emit({ type: 'item_complete', item }, 'realtime', eventId);
        }
        return;
      }
      if (type === 'permission.resolved' && typeof payload.requestId === 'string') {
        const interaction = announcedInteractions.get(`interaction:${payload.requestId}`);
        if (interaction && !interaction.settled) {
          interaction.settled = true;
          emit({ type: 'server_request_resolved', requestId: interaction.id }, 'realtime', eventId);
        }
        return;
      }
      if (type === 'permission.requested' || type === 'permission.resolved' || type === 'session.titleUpdated' || type === 'session.updated' || type === 'streamRecovery.updated') {
        // 权限决策通知由反向请求通道承载;标题/会话投影/恢复锚点事件 Relay 不消费。
        return;
      }
      if (type === 'turn.completed') {
        const prompt = activePrompt;
        announcedInteractions.clear();
        const usage = payload.usage && typeof payload.usage === 'object' ? payload.usage as RecordValue : {};
        // turn.completed 的 usage 是整回合累计计费口径(每步全量 input 重复计入,长回合远超窗口),
        // 不能当作上下文占用;上下文占用以最后一步 session.updated 的单步用量为准。
        // outputTokens 是逐次请求的真实产出,累计口径对 output 仍有意义,保留累计值。
        const step = lastStepUsage;
        const latestUsage: ZcodeUsage = {
          inputTokens: Number(usage.inputTokens ?? 0),
          cachedInputTokens: Number(usage.cacheReadTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? 0),
          reasoningOutputTokens: Number(usage.reasoningTokens ?? 0),
          totalTokens: Number(usage.totalTokens ?? Number(usage.inputTokens ?? 0) + Number(usage.outputTokens ?? 0)),
          modelContextWindow: lastObservedContextWindow,
        };
        const contextUsage: ZcodeUsage = step
          ? {
            inputTokens: step.inputTokens,
            cachedInputTokens: step.cachedInputTokens,
            outputTokens: Number(usage.outputTokens ?? 0),
            reasoningOutputTokens: Number(usage.reasoningTokens ?? 0),
            totalTokens: step.inputTokens + Number(usage.outputTokens ?? 0),
            modelContextWindow: lastObservedContextWindow,
          }
          : latestUsage;
        // 上下文占用跟踪与会话级 token_usage 用真实单步口径;message_complete 的
        // usage(供 turnOutputUsage 增量)保持累计计费口径不变。
        if (contextUsage.totalTokens > 0) {
          if (lastContextTokens !== null && contextUsage.totalTokens < lastContextTokens * 0.5 && lastContextTokens >= 50_000) {
            emit({
              type: 'system_notice',
              noticeType: 'context_compaction',
              title: '已整理上下文',
              message: `ZCode 已自动压缩较早的上下文（${Math.round(lastContextTokens).toLocaleString()} → ${contextUsage.totalTokens.toLocaleString()} Tokens）。`,
              contextCompaction: {
                threadId: externalSessionId!,
                turnId: `zcode-compact:${Math.round(lastContextTokens)}->${Math.round(contextUsage.totalTokens)}`,
              },
            }, 'request_response', eventId);
          }
          lastContextTokens = contextUsage.totalTokens;
        }
        const consumption = prompt?.started && completionIdentity ? readTokenConsumption({
          source: 'zcode_turn', turnId: prompt.turnId, providerIdentity: completionIdentity,
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
          ...(usage.cacheReadTokens === undefined ? {} : { cachedInputTokens: usage.cacheReadTokens }),
          ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteInputTokens: usage.cacheWriteTokens }),
          ...(usage.reasoningTokens === undefined ? {} : { reasoningOutputTokens: usage.reasoningTokens }),
        }) : undefined;
        emit({ type: 'token_usage', usage: contextUsage, ...(consumption ? { consumption } : {}) }, 'request_response', eventId);
        const content = typeof payload.response === 'string' ? payload.response : '';
        if (prompt?.started) {
          finishPrompt(prompt);
          emit({
            type: 'message_complete',
            turnId: prompt.turnId,
            content: content || prompt.finalContent,
            ...(prompt.processContent ? { processContent: prompt.processContent } : {}),
            usage: {
              promptTokens: latestUsage.inputTokens,
              completionTokens: latestUsage.outputTokens,
              totalTokens: latestUsage.totalTokens,
            },
          }, 'request_response', eventId);
        }
        return;
      }
      // turn.started 无需独立事件;模型请求 started/completed 噪声忽略,provider_request_sent 由 send 时发出。
    };

    const attach = () => {
      const offMessage = transport.onMessage(onTransportMessage);
      const offError = transport.onError(error => emitError(error, 'process_exit'));
      const offClose = transport.onClose(() => closeConnection(true));
      return () => { offMessage(); offError(); offClose(); };
    };
    let unsubscribe = attach();
    const detach = () => {
      if (detached) return;
      detached = true;
      unsubscribe();
      connectionCounts.set(transport, (connectionCounts.get(transport) ?? 1) - 1);
      this.manager.release(options.sessionId);
    };
    const closeConnection = (notifyRuntimeLater: boolean) => {
      if (closed) return;
      closed = true;
      if (activePrompt) finishPrompt(activePrompt);
      detach();
      for (const [, entry] of pendingRequests) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error('ZCode app-server 连接已断开'));
      }
      pendingRequests.clear();
      if (notifyRuntimeLater) setTimeout(() => options.onClosed(), 0);
    };

    const waitForOpen = () => new Promise<void>((resolve, reject) => {
      if (transport.state === 'open') return resolve();
      if (transport.state === 'closed') return reject(new Error('ZCode app-server transport 已关闭'));
      const offOpen = transport.onOpen(() => { cleanup(); resolve(); });
      const offError = transport.onError((error) => { cleanup(); reject(error); });
      const offClose = transport.onClose(() => { cleanup(); reject(new Error('ZCode app-server transport 已关闭')); });
      const cleanup = () => { offOpen(); offError(); offClose(); };
    });

    const initialize = async (resuming: boolean) => {
      await waitForOpen();
      if (closed) return;
      options.onPerformanceMilestone?.('transport_opened');
      const params: RecordValue = externalSessionId
        ? { sessionId: externalSessionId, workspace: { workspacePath: options.cwd, workspaceKey: options.cwd } }
        : { workspace: { workspacePath: options.cwd, workspaceKey: options.cwd }, mode: 'build' };
      const result = await request(externalSessionId ? 'session/resume' : 'session/create', params);
      const sessionId = result?.projection?.sessionId && result.projection.sessionId !== 'unknown'
        ? result.projection.sessionId
        : result?.session?.sessionId ?? null;
      if (!sessionId) throw new Error('ZCode 未返回 sessionId');
      if (externalSessionId && sessionId !== externalSessionId) throw new Error('ZCode 恢复会话标识不一致');
      externalSessionId = sessionId;
      // 订阅事件流:不订阅则 send 后收不到任何 session/event(流式与终态都依赖它)。
      await request('session/subscribe', { sessionId: externalSessionId, deliveryKind: 'desktop-continuous' });
      options.onPerformanceMilestone?.('external_session_ready');
      try { if (!resuming) await options.onSessionReady(externalSessionId!); }
      catch { throw new Error('ZCode 外部会话标识保存失败'); }
      if (closed) throw new Error('ZCode 连接已失效');
      const catalog = parseZcodeModelCatalog(result);
      sessionCatalog = catalog;
      this.modelProviders = new Map((Array.isArray(result?.settings?.model?.available) ? result.settings.model.available : []).flatMap((entry: RecordValue) => {
        const modelId = entry?.ref?.modelId;
        const providerId = entry?.ref?.providerId;
        return (typeof modelId === 'string' && typeof providerId === 'string') ? [[modelId, providerId]] : [];
      }));
      this.captureCatalog(catalog);
      const current = result?.settings?.model?.current ?? result?.settings?.model?.available?.find?.((model: RecordValue) => model?.isDefault)?.ref ?? null;
      if (current?.modelId) {
        currentModelId = String(current.modelId);
        // create/resume 观察到的生效等级回填状态,后续 setModel 的变更判断以它为基线。
        const observedLevel = typeof current?.options?.reasoningLevel === 'string' ? current.options.reasoningLevel.trim() : '';
        if (observedLevel) currentReasoningLevel = observedLevel;
        emit({ type: 'model_info', model: currentModelId, modelProvider: 'ZCode', ...(current?.options?.reasoningLevel ? { reasoningEffort: String(current.options.reasoningLevel) } : {}) });
      }
      const currentEntry = (Array.isArray(result?.settings?.model?.available) ? result.settings.model.available : [])
        .find?.((model: RecordValue) => model?.ref?.modelId === current?.modelId);
      if (Number.isFinite(Number(currentEntry?.contextWindow)) && Number(currentEntry?.contextWindow) > 0) {
        lastObservedContextWindow = Number(currentEntry.contextWindow);
      }
    };
    readyPromise = initialize(false);
    readyPromise.catch((error) => emitError(error));

    const send = (content: string, turnOptions?: EngineTurnOptions) => {
      if (activePrompt) {
        emit({ type: 'error', diagnostic: {
          code: 'ZCODE_PROVIDER_ERROR', phase: 'send', retryable: false,
          userMessage: 'ZCode 会话已有任务正在执行', providerClass: 'unknown',
        } });
        return;
      }
      if (closed) throw new Error('ZCode 连接已关闭');
      if (detached) {
        const fresh = this.manager.acquire(options.sessionId, options.cwd!);
        if (fresh === transport) {
          this.manager.release(options.sessionId);
          throw new Error('ZCode 无法隔离旧回合');
        }
        transport = fresh;
        detached = false;
        connectionCounts.set(transport, (connectionCounts.get(transport) ?? 0) + 1);
        unsubscribe = attach();
        currentModelId = currentReasoningLevel = null;
        readyPromise = initialize(true);
        readyPromise.catch(error => { emitError(error); closeConnection(true); });
      }
      emit({ type: 'request_forwarded' }, 'local');
      const prompt: ActiveZcodePrompt = {
        turnId: `zcode-turn:${randomUUID()}`,
        finalContent: '',
        processContent: '',
        cancelRequested: false,
        started: false,
        idleTimer: null,
        promise: Promise.resolve(),
      };
      activePrompt = prompt;
      const task = readyPromise.then(async () => {
        if (closed || activePrompt !== prompt || prompt.cancelRequested) return;
        try {
          const desiredModelId = turnOptions
            ? turnOptions.preferences.modelId ?? currentModelId
            : currentModelId;
          const modelChanged = desiredModelId && desiredModelId !== currentModelId;
          const reasoning = sessionCatalog?.models.find(model => model.id === desiredModelId)?.reasoning;
          const requested = turnOptions?.preferences.reasoningEffort;
          const supported = requested && (!reasoning || reasoning.options.some(option => option.id === requested));
          const fallback = reasoning ? reasoning.defaultOptionId : this.defaultReasoningFor(desiredModelId);
          const desiredReasoning = supported ? requested
            : turnOptions || modelChanged ? fallback : currentReasoningLevel ?? fallback;
          const reasoningChanged = desiredReasoning && desiredReasoning !== currentReasoningLevel;
          if (modelChanged || (desiredModelId && reasoningChanged)) {
            const result = await request('session/setModel', {
              sessionId: externalSessionId,
              model: {
                providerId: this.modelProviders.get(desiredModelId!) ?? (desiredModelId!.includes('/') ? desiredModelId!.split('/')[0] : undefined),
                modelId: desiredModelId,
                ...(desiredReasoning ? { options: { reasoningLevel: desiredReasoning } } : {}),
              },
            });
            if (closed || activePrompt !== prompt) return;
            currentModelId = desiredModelId!;
            currentReasoningLevel = desiredReasoning ?? (modelChanged ? null : currentReasoningLevel);
            if (prompt.cancelRequested) return;
            void result;
          }
          if (currentModelId) {
            emit({ type: 'model_info', model: currentModelId, modelProvider: 'ZCode', ...(currentReasoningLevel ? { reasoningEffort: currentReasoningLevel } : {}) });
          }
          if (closed || activePrompt !== prompt || prompt.cancelRequested) return;
          prompt.started = true;
          lastStepUsage=null;
          refreshPromptActivity();
          options.onPerformanceMilestone?.('provider_request_sent');
          emit({ type: 'turn_start', turnId: prompt.turnId });
          await request('session/send', { sessionId: externalSessionId!, content }, 0);
          if (activePrompt !== prompt) return;
          refreshPromptActivity();
          options.onInputAccepted?.(prompt.turnId, content);
          // 终态由 turn.completed 事件承载;send 应答只代表受理。timeoutMs<=0 视为不限时。
        } catch (error) {
          if (activePrompt !== prompt) return;
          finishPrompt(prompt);
          if (!prompt.cancelRequested || prompt.started) emitError(error);
        }
      }).finally(() => {
        if (!prompt.started) finishPrompt(prompt);
      }).catch(() => { /* readyPromise already reports handshake errors. */ });
      prompt.promise = task;
    };

    return {
      send,
      cancel: async () => {
        const prompt = activePrompt;
        if (!prompt) return 'terminal';
        prompt.cancelRequested = true;
        if (!prompt.started) {
          await prompt.promise;
          return;
        }
        try {
          await request('session/stop', { sessionId: externalSessionId }, this.cancelConfirmationTimeoutMs);
          if (activePrompt !== prompt) return 'terminal';
          finishPrompt(prompt);
          if (!prompt.providerTurnId) {
            // 旧回合没有可过滤的 ID，输入文本也可能完全相同。续聊时必须使用另一条传输。
            retiredTransports.add(transport);
            this.manager.retire(transport);
            detach();
          }
        } catch (error) {
          if (activePrompt !== prompt && !closed) return 'terminal';
          try{this.diagnostic(mapZcodeError(error, { phase: 'cancel' }).code ?? '');}catch{/* Diagnostic only. */}
          throw new Error('ZCODE_CANCEL_UNCONFIRMED');
        }
      },
      respondToInteraction: (requestId, result) => {
        const interaction = [...announcedInteractions.values()].find((pending) => pending.id === requestId);
        if (!interaction || interaction.settled) throw new Error('ZCode 交互请求已结束');
        transport.send({ id: requestId, result: result as RecordValue });
        interaction.settled = true;
        // 不发 server_request_resolved：本地回显会先于用户决定记账被路由到
        // resolved_elsewhere 分支，把刚点的授权误标成"由引擎侧结束"。
      },
      close: () => {
        if (closed) return;
        closeConnection(false);
      },
    };
  }
}
