import { createHash, randomUUID } from 'node:crypto';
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
import { JsonRpcCore, JsonRpcRemoteError } from '../engine/json-rpc/core.js';
import { sanitizeEngineErrorMessage, sanitizeLocalErrorMessage } from '../engine/diagnostics.js';
import { OPENCODE_CLIENT_CAPABILITIES } from './capabilities.js';
import { openCodeProcessManager, type OpenCodeProcessManager } from './process-manager.js';
import {
  AcpInitializeResultSchema,
  AcpPromptResultSchema,
  AcpSessionResultSchema,
  AcpSessionUpdateSchema,
} from './acp-schema.js';
import { classifyOpenCodeCapacityMetadata, mapOpenCodeError, OpenCodePromptStalledError } from './errors.js';
import { validateEngineConcurrencyResource, type EngineConcurrencyContext } from '../engine/concurrency/types.js';
import { discoverOpenCodeModels, parseOpenCodeModelCatalog } from './model-catalog.js';
import type { EngineModelCatalog } from '../engine/models/types.js';
import type { EngineInteractionAdapter } from '../engine/facets.js';
import { ACP_FORM_ELICITATION_METHOD, createAcpInteractionAdapter, type AcpInteractionOptions } from '../engine/acp/interactions.js';
import { readAcpText } from '../engine/acp/content.js';
import { AcpFileChangeReport } from '../engine/acp/file-changes.js';
import { RELAY_FILE_CHANGE_REPORT_TOOL } from '../messages/file-change-report.js';
import { captureOpenCodePromptCursor, defaultOpenCodeHistoryDatabase, readOpenCodePromptSteps } from '../storage/opencode-token-history.js';
import { normalizeOpenCodeStep, type OpenCodeHistoryRequest } from '../storage/codex-history-contract.js';

const DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS = 10_000;
export const DEFAULT_PROMPT_IDLE_TIMEOUT_MS = 20 * 60_000;

type RecordValue = Record<string, any>;
type OpenCodeUsage = Extract<EngineEvent, { type: 'token_usage' }>['usage'];

const acpInteractionOptions = {
  toolKindMapping: (kind) => kind === 'execute' ? 'command' : kind === 'edit' ? 'file' : 'permissions',
} satisfies AcpInteractionOptions;

export const openCodeInteractionAdapter: EngineInteractionAdapter = createAcpInteractionAdapter(acpInteractionOptions);
const doubaoInteractionAdapter = createAcpInteractionAdapter({
  ...acpInteractionOptions,
  // 豆包同时用 reject_once 标注普通拒绝和结束整轮的选项。
  turnStoppingPermissionOptionId: 'reject_and_stop',
});

interface ActiveOpenCodePrompt {
  turnId: string;
  finalContent: string;
  finalItemId: string | null;
  processContent: string;
  thoughtItemId: string | null;
  fileChangeReport?: AcpFileChangeReport;
  contextWindow: number | null;
  cancelRequested: boolean;
  started: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  rejectStall: (error: Error) => void;
  promise: Promise<void>;
}

function stableId(sessionId: string, kind: string, sequence: number): string {
  return `opencode:${createHash('sha256').update(`${sessionId}:${kind}:${sequence}`).digest('hex').slice(0, 20)}`;
}

function toolItem(update: RecordValue, fallbackId: string): EngineTurnItem {
  const status = update.status === 'completed' || update.status === 'failed'
    ? 'completed'
    : 'in_progress';
  const rawInput = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : undefined;
  const title = typeof update.title === 'string' ? update.title : undefined;
  return {
    id: typeof update.toolCallId === 'string' ? update.toolCallId : fallbackId,
    type: 'dynamicToolCall',
    status,
    details: {
      // Keep the common process-item field names used by the frontend. ACP's
      // `title` is the human label, while the actual tool identity is carried
      // separately by OpenCode in the title/kind pair.
      title,
      toolName: typeof update.kind === 'string' ? update.kind : title,
      kind: typeof update.kind === 'string' ? update.kind : undefined,
      input: rawInput,
      arguments: rawInput,
      output: readAcpText(update.content) || undefined,
      ...(status === 'completed' ? { success: update.status !== 'failed' } : {}),
    },
  };
}

function planItem(id: string, entries: unknown[]): EngineTurnItem {
  const plan = entries.flatMap(entry => {
    if (!entry || typeof entry !== 'object') return [];
    const { content, status } = entry as { content?: unknown; status?: unknown };
    if (typeof content !== 'string' || !content.trim()) return [];
    if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') return [];
    return [{ step: content, status: status === 'in_progress' ? 'inProgress' : status }];
  });
  return {
    id,
    type: 'plan',
    status: plan.every(entry => entry.status === 'completed') ? 'completed' : 'in_progress',
    details: { plan },
  };
}

export interface OpenCodeAdapterOptions {
  acpEngine?: 'opencode' | 'doubao';
  manager?: OpenCodeProcessManager;
  getAvailability?: () => EngineAvailability;
  requestTimeoutMs?: number;
  cancelConfirmationTimeoutMs?: number;
  promptIdleTimeoutMs?: number;
  diagnostic?: (message: string) => void;
  inspectLocalHealth?: () => Promise<EngineLocalHealth>;
  listModels?: () => Promise<EngineModelCatalog>;
  modelDiscoveryCwd?: string;
  onModelCatalog?: (catalog: EngineModelCatalog) => void;
  usageDatabase?: string;
}

export class OpenCodeAdapter implements EngineAdapter {
  readonly id: 'opencode' | 'doubao';
  readonly descriptor;
  private readonly manager: OpenCodeProcessManager;
  private readonly getCurrentAvailability: () => EngineAvailability;
  private readonly requestTimeoutMs: number;
  private readonly cancelConfirmationTimeoutMs: number;
  private readonly promptIdleTimeoutMs: number;
  private readonly diagnostic: (message: string) => void;
  private readonly listModelsImpl: () => Promise<EngineModelCatalog>;
  private readonly onModelCatalog: (catalog: EngineModelCatalog) => void;
  private readonly usageDatabase: string | null;
  private defaultModelId: string | null = null;
  readonly health;
  readonly concurrency = {
    resolveResource: (_context: EngineConcurrencyContext) => validateEngineConcurrencyResource({
      resourceKey: `${this.id}:default`,
      providerKey: null,
      label: this.descriptor.label,
      defaultMaxActiveTurns: 4,
    }),
  };
  readonly interactions: EngineInteractionAdapter;
  readonly recovery = { restartMode: 'interrupt' as const };

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.id = options.acpEngine ?? 'opencode';
    this.interactions = this.id === 'doubao' ? doubaoInteractionAdapter : openCodeInteractionAdapter;
    this.descriptor = ENGINE_CATALOG[this.id];
    this.manager = options.manager ?? openCodeProcessManager;
    this.getCurrentAvailability = options.getAvailability ?? (() => ({
      available: false,
      code: 'OPENCODE_NOT_READY',
      message: 'OpenCode 尚未通过 ACP readiness 检查',
    }));
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
    this.cancelConfirmationTimeoutMs = options.cancelConfirmationTimeoutMs ?? DEFAULT_CANCEL_CONFIRMATION_TIMEOUT_MS;
    this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? DEFAULT_PROMPT_IDLE_TIMEOUT_MS;
    this.diagnostic = options.diagnostic ?? (() => undefined);
    this.listModelsImpl = options.listModels
      ?? (() => discoverOpenCodeModels(this.manager, options.modelDiscoveryCwd ?? process.cwd(), { engineId: this.id }));
    this.onModelCatalog = options.onModelCatalog ?? (() => undefined);
    this.usageDatabase = this.id === 'opencode' ? options.usageDatabase ?? defaultOpenCodeHistoryDatabase() : null;
    this.health = {
      inspectLocal: options.inspectLocalHealth ?? (async () => {
        const availability = this.getCurrentAvailability();
        return createUncheckedEngineHealth({
          engineId: this.id,
          available: availability.available,
          code: availability.code,
          message: availability.message || (availability.available ? 'OpenCode 可用' : 'OpenCode 不可用'),
          process: 'on_demand',
        });
      }),
    };
  }

  readonly availability = { getCurrent: () => this.getCurrentAvailability() };
  readonly diagnostics = {
    classify: (error: unknown, context: Parameters<typeof mapOpenCodeError>[1]) => this.mapAcpError(error, context),
  };
  readonly runtime = { connect: (options: EngineConnectionOptions) => this.connect(options) };
  readonly models = { listModels: async () => {
    const catalog = await this.listModelsImpl();
    this.captureCatalogDefaults(catalog);
    return catalog;
  } };

  private captureCatalogDefaults(catalog: EngineModelCatalog): void {
    const defaultModel = catalog.models.find((model) => model.isDefault);
    this.defaultModelId = defaultModel?.id ?? this.defaultModelId;
  }

  private mapAcpError(error: unknown, context?: Parameters<typeof mapOpenCodeError>[1]) {
    const diagnostic = mapOpenCodeError(error, context);
    if (this.id === 'opencode') return diagnostic;
    const originalMessage = diagnostic.originalMessage && sanitizeLocalErrorMessage(diagnostic.originalMessage);
    if (error instanceof JsonRpcRemoteError && (error.rpcCode === 429
      || /\b710022004\b|too many requests|capacity_exceeded/i.test(error.message))) {
      return {
        ...diagnostic, code: 'DOUBAO_RATE_LIMITED', userMessage: '豆包服务暂时限流，请稍后重试。',
        originalMessage, providerClass: 'rate_limit' as const, retryable: true,
      };
    }
    return {
      ...diagnostic,
      code: diagnostic.code ? diagnostic.code.replace(/^OPENCODE_/, 'DOUBAO_') : 'DOUBAO_PROVIDER_ERROR',
      userMessage: diagnostic.userMessage.replaceAll('OpenCode', this.descriptor.label),
      originalMessage: originalMessage || undefined,
    };
  }

  private connect(options: EngineConnectionOptions): EngineConnection {
    const label = this.descriptor.label;
    const usageDatabase = this.usageDatabase;
    if (!options.cwd) throw new Error(`${label} 会话缺少项目目录`);
    const transport = this.manager.getOrCreate(options.sessionId, options.cwd);
    const rpc = new JsonRpcCore(transport, { defaultTimeoutMs: this.requestTimeoutMs });
    let externalSessionId = options.externalSessionId;
    let closed = false;
    let sequence = 0;
    let replaying = Boolean(externalSessionId);
    let activePrompt: ActiveOpenCodePrompt | null = null;
    let forceShutdownRequested = false;
    let baselineModelId: string | null = null;
    let currentModelId: string | null = null;
    let modelConfigId: string | null = null;

    const emitEnvelope = createEngineEventEmitter({ engineId: this.id, emit: options.onEvent });
    const emit = (event: EngineEvent, source: EngineEventSource = 'realtime') => {
      if (!closed) emitEnvelope(event, {
        source,
        ...(externalSessionId ? { externalSessionId } : {}),
        ...('turnId' in event && typeof event.turnId === 'string' ? { externalTurnId: event.turnId } : {}),
      });
    };
    const emitError = (error: unknown, source: EngineEventSource = 'realtime') => {
      const mapped = this.mapAcpError(error);
      emit({ type: 'error', diagnostic: mapped }, source);
    };
    const refreshPromptActivity = () => {
      const prompt = activePrompt;
      if (!prompt?.started) return;
      if (prompt.idleTimer) clearTimeout(prompt.idleTimer);
      prompt.idleTimer = setTimeout(() => {
        prompt.rejectStall(new OpenCodePromptStalledError(this.promptIdleTimeoutMs));
      }, this.promptIdleTimeoutMs);
      prompt.idleTimer.unref?.();
    };
    const closeTransport = (force: boolean, notifyRuntimeLater: boolean) => {
      if (closed) return;
      forceShutdownRequested ||= force;
      closed = true;
      rpc.rejectAll();
      if (forceShutdownRequested) transport.terminate();
      else transport.close();
      void this.manager.release(options.sessionId, transport).catch((error) => this.diagnostic(mapOpenCodeError(error, { phase: 'close' }).code ?? ''));
      if (notifyRuntimeLater) setTimeout(() => options.onClosed(), 0);
    };
    const waitForOpen = () => new Promise<void>((resolve, reject) => {
      if (transport.state === 'open') return resolve();
      if (transport.state === 'closed') return reject(new Error('OpenCode ACP transport 已关闭'));
      const offOpen = transport.onOpen(() => { cleanup(); resolve(); });
      const offError = transport.onError((error) => { cleanup(); reject(error); });
      const offClose = transport.onClose(() => { cleanup(); reject(new Error('OpenCode ACP transport 已关闭')); });
      const cleanup = () => { offOpen(); offError(); offClose(); };
    });

    const handleUpdate = (params: unknown) => {
      const parsed = AcpSessionUpdateSchema.safeParse(params);
      if (!parsed.success || parsed.data.sessionId !== externalSessionId) return;
      const update = parsed.data.update as RecordValue;
      this.manager.touch(options.sessionId);
      refreshPromptActivity();
      if (replaying) return;
      const kind = update.sessionUpdate;
      if (kind !== 'agent_thought_chunk' && activePrompt && (kind === 'agent_message_chunk'
        || kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan')) {
        activePrompt.thoughtItemId = null;
      }
      if (kind === 'agent_message_chunk') {
        if (!activePrompt?.started) return;
        const chunk = readAcpText(update.content);
        const content = activePrompt.fileChangeReport?.push(chunk) ?? chunk;
        if (!content) return;
        const itemId = typeof update.messageId === 'string' ? update.messageId : `${activePrompt.turnId}:answer`;
        activePrompt.finalContent += content;
        activePrompt.finalItemId = itemId;
        emit({ type: 'delta', itemId, content, phase: 'final_answer' });
        return;
      }
      if (kind === 'agent_thought_chunk') {
        if (!activePrompt?.started) return;
        const content = readAcpText(update.content);
        if (!content) return;
        const itemId = typeof update.messageId === 'string'
          ? `${update.messageId}:commentary`
          : activePrompt.thoughtItemId ?? `${activePrompt.turnId}:commentary:${++sequence}`;
        activePrompt.thoughtItemId = itemId;
        activePrompt.processContent += content;
        emit({ type: 'delta', itemId, content, phase: 'commentary' });
        return;
      }
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        if (!activePrompt?.started) return;
        const item = toolItem(update, stableId(options.sessionId, kind, ++sequence));
        emit(item.status === 'completed' ? { type: 'item_complete', item } : { type: 'item_start', item });
        return;
      }
      if (kind === 'plan' && activePrompt?.started && Array.isArray(update.entries)) {
        const item = planItem(`${activePrompt.turnId}:plan`, update.entries);
        emit(item.status === 'completed' ? { type: 'item_complete', item } : { type: 'item_start', item });
        return;
      }
      if (kind === 'usage_update') {
        // ACP used is context occupancy. The native step records supply consumption.
        if (activePrompt && Number.isSafeInteger(update.size) && update.size > 0) activePrompt.contextWindow = update.size;
        return;
      }
      if (kind === 'config_option_update') {
        const optionsList = Array.isArray(update.configOptions) ? update.configOptions : [];
        const model = optionsList.find((entry: any) => entry?.category === 'model' || entry?.id === 'model');
        const modelValue = model?.currentValue;
        if (typeof model?.id === 'string') modelConfigId = model.id;
        if (typeof modelValue === 'string' && modelValue.length > 0) {
          currentModelId = modelValue;
          emit({ type: 'model_info', model: modelValue, modelProvider: label });
        }
      }
    };

    rpc.onNotification((message) => {
      if (message.method === 'session/update') handleUpdate(message.params);
    });
    rpc.onServerRequest((message) => {
      this.manager.touch(options.sessionId);
      refreshPromptActivity();
      const params = (message.params && typeof message.params === 'object' ? message.params : {}) as RecordValue;
      if (message.method === ACP_FORM_ELICITATION_METHOD && this.id === 'doubao') {
        if (params.mode !== 'form' || !activePrompt?.started || activePrompt.cancelRequested || !externalSessionId || params.sessionId !== externalSessionId) {
          rpc.respondError(message.id!, -32602, 'Relay 仅接受当前豆包回合的会话内确认表单');
          return;
        }
        emit({ type: 'server_request', requestId: message.id!, method: message.method, params });
        return;
      }
      if (message.method === 'session/request_permission' || message.method === 'session/request_user_input') {
        emit({
          type: 'server_request',
          requestId: message.id!,
          method: message.method,
          params,
        });
        return;
      }
      rpc.respondError(message.id!, -32601, `Relay 不支持 ${label} 客户端请求：${message.method}`);
      emit({ type: 'system_notice', noticeType: 'warning', title: `${label} 请求不受支持`, message: String(message.method) });
    });
    transport.onError((error) => emitError(error, 'process_exit'));
    transport.onClose(() => { if (!closed) { closed = true; options.onClosed(); } });

    const ready = (async () => {
      await waitForOpen();
      options.onPerformanceMilestone?.('transport_opened');
      const initialized = AcpInitializeResultSchema.parse(await rpc.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: this.id === 'doubao' ? { elicitation: { form: {} } } : OPENCODE_CLIENT_CAPABILITIES,
        clientInfo: { name: 'relay', version: '1.0.0' },
      }));
      if (initialized.protocolVersion !== 1) throw new Error('OpenCode ACP 协议版本不兼容');
      options.onPerformanceMilestone?.('protocol_initialized');
      const result = AcpSessionResultSchema.parse(await rpc.request(
        externalSessionId ? 'session/load' : 'session/new',
        externalSessionId
          ? { sessionId: externalSessionId, cwd: options.cwd, mcpServers: [] }
          : { cwd: options.cwd, mcpServers: [] },
      ));
      if (!externalSessionId) externalSessionId = result.sessionId ?? null;
      if (!externalSessionId) throw new Error('OpenCode 未返回 sessionId');
      options.onPerformanceMilestone?.('external_session_ready');
      try { await options.onSessionReady(externalSessionId); }
      catch { throw new Error('OpenCode 外部会话标识保存失败'); }
      if (closed) throw new Error('OpenCode 连接已失效');
      replaying = false;
      const modelOption = result.configOptions
        ?.find((entry) => entry.id === 'model' || entry.category === 'model');
      modelConfigId = modelOption?.id ?? modelConfigId;
      const modelId = typeof modelOption?.currentValue === 'string' && modelOption.currentValue.length > 0
        ? modelOption.currentValue
        : undefined;
      currentModelId = modelId ?? null;
      const observedCatalog = { ...parseOpenCodeModelCatalog(result), engineId: this.id };
      if (!options.externalSessionId) this.captureCatalogDefaults(observedCatalog);
      baselineModelId = this.defaultModelId ?? currentModelId;
      if (modelId) emit({ type: 'model_info', model: modelId, modelProvider: label });
      if (!options.externalSessionId || this.defaultModelId) {
        this.onModelCatalog(this.defaultModelId
          ? {
            ...observedCatalog,
            models: observedCatalog.models.map((entry) => ({
              ...entry, isDefault: entry.id === this.defaultModelId,
            })),
          }
          : observedCatalog);
      }
    })();
    ready.catch(emitError);

    const send = (content: string, turnOptions?: EngineTurnOptions) => {
      if (activePrompt) {
        emit({ type: 'error', diagnostic: {
          code: `${this.id.toUpperCase()}_PROVIDER_ERROR`, phase: 'send', retryable: false,
          userMessage: `${label} 会话已有任务正在执行`, providerClass: 'unknown',
        } });
        return;
      }
      emit({ type: 'request_forwarded' }, 'local');
      let rejectStall!: (error: Error) => void;
      const stall = new Promise<never>((_resolve, reject) => { rejectStall = reject; });
      const turnKey = randomUUID();
      const prompt: ActiveOpenCodePrompt = {
        turnId: `${this.id}-turn:${turnKey}`,
        finalContent: '',
        finalItemId: null,
        processContent: '',
        thoughtItemId: null,
        fileChangeReport: this.id === 'doubao' ? new AcpFileChangeReport(turnKey) : undefined,
        contextWindow: null,
        cancelRequested: false,
        started: false,
        idleTimer: null,
        rejectStall,
        promise: Promise.resolve(),
      };
      activePrompt = prompt;
      const task = ready.then(async () => {
        if (closed || activePrompt !== prompt || prompt.cancelRequested) return;
        this.manager.setBusy(options.sessionId, true);
        try {
          const desiredModelId = turnOptions
            ? turnOptions.preferences.modelId ?? baselineModelId
            : currentModelId;
          if (desiredModelId && desiredModelId !== currentModelId) {
            const setLegacyModel = () => rpc.request('session/set_model', {
              sessionId: externalSessionId,
              modelId: desiredModelId,
            });
            const result = this.id === 'doubao' && modelConfigId
              ? await rpc.request('session/set_config_option', {
                sessionId: externalSessionId, configId: modelConfigId, value: desiredModelId,
              }).catch(error => {
                if (error instanceof JsonRpcRemoteError && error.rpcCode === -32601 && !prompt.cancelRequested && !closed) {
                  return setLegacyModel();
                }
                throw error;
              })
              : await setLegacyModel();
            if (closed || activePrompt !== prompt || prompt.cancelRequested) return;
            currentModelId = typeof (result as RecordValue)?.modelId === 'string'
              ? String((result as RecordValue).modelId)
              : desiredModelId;
          }
          if (currentModelId) emit({ type: 'model_info', model: currentModelId, modelProvider: label });
          if (closed || activePrompt !== prompt || prompt.cancelRequested) return;
          const nativeSessionId = externalSessionId;
          const cursor = nativeSessionId && usageDatabase ? this.readUsage(() =>
            captureOpenCodePromptCursor(usageDatabase, nativeSessionId)) : null;
          prompt.started = true;
          refreshPromptActivity();
          options.onPerformanceMilestone?.('provider_request_sent');
          emit({ type: 'turn_start', turnId: prompt.turnId });
          let result: ReturnType<typeof AcpPromptResultSchema.parse>;
          let usage: OpenCodeUsage | null = null;
          try {
            result = AcpPromptResultSchema.parse(await Promise.race([rpc.request('session/prompt', {
              sessionId: externalSessionId,
              prompt: [{ type: 'text', text: prompt.fileChangeReport
                ? `${content}\n\n${prompt.fileChangeReport.instruction}`
                : content }],
            }, { timeoutMs: null }), stall]));
          } finally {
            // An ACP error can follow successful model steps in the same prompt.
            if (!closed && cursor && nativeSessionId && usageDatabase) {
              const steps = this.readUsage(() =>
                readOpenCodePromptSteps(usageDatabase, nativeSessionId, cursor, content));
              if (steps?.length) {
                usage = this.sumSteps(steps, prompt.contextWindow);
                if (usage) emit({ type: 'token_usage', usage, openCodeSteps: steps }, 'request_response');
              }
            }
          }
          options.onInputAccepted?.(prompt.turnId, content);
          const fileChanges = prompt.fileChangeReport?.finish();
          if (result.stopReason !== 'cancelled' && fileChanges) {
            if (fileChanges.text) {
              const itemId = prompt.finalItemId ?? `${prompt.turnId}:answer`;
              prompt.finalItemId = itemId;
              prompt.finalContent += fileChanges.text;
              emit({ type: 'delta', itemId, content: fileChanges.text, phase: 'final_answer' });
            }
            if (fileChanges.report && prompt.finalContent.trim()) {
              emit({ type: 'item_complete', item: {
                id: `${prompt.turnId}:file-changes`, type: 'dynamicToolCall', status: 'completed',
                tool: RELAY_FILE_CHANGE_REPORT_TOOL, namespace: null, success: true, arguments: fileChanges.report,
              } });
            }
          }
          emit({ type: 'turn_complete', turnId: prompt.turnId }, 'request_response');
          if (result.stopReason === 'cancelled') {
            if (!prompt.cancelRequested) {
              emit({ type: 'error', diagnostic: this.mapAcpError(new Error(`${label} 回合已取消`), { phase: 'cancel' }) }, 'request_response');
            }
          } else if (!prompt.finalContent.trim()) {
            const capacity = classifyOpenCodeCapacityMetadata(result._meta);
            // 空正文时 stopReason（refusal/max_tokens 等）是唯一的失败线索，拼进原文供界面展示
            const reason = result.stopReason?.trim() || '';
            emit({ type: 'error', diagnostic: {
              code: `${this.id.toUpperCase()}_FINAL_ANSWER_MISSING`,
              phase: 'stream',
              retryable: true,
              userMessage: '未生成最终回复',
              providerClass: capacity?.providerClass || 'unknown',
              ...(reason ? { originalMessage: sanitizeEngineErrorMessage(`未生成最终回复（stopReason: ${reason}）`) } : {}),
              ...(capacity?.retryAfterMs !== undefined ? { retryAfterMs: capacity.retryAfterMs } : {}),
            } }, 'request_response');
          } else {
            emit({
              type: 'message_complete',
              turnId: prompt.turnId,
              content: prompt.finalContent,
              ...(prompt.processContent ? { processContent: prompt.processContent } : {}),
              ...(prompt.finalItemId ? { finalAnswerItemId: prompt.finalItemId } : {}),
              ...(usage ? { usage: {
                promptTokens: usage.inputTokens,
                completionTokens: usage.outputTokens,
                totalTokens: usage.totalTokens,
              } } : {}),
            }, 'request_response');
          }
        } catch (error) {
          if (!prompt.cancelRequested) {
            if (error instanceof OpenCodePromptStalledError) forceShutdownRequested = true;
            emitError(error);
            if (error instanceof OpenCodePromptStalledError) closeTransport(true, false);
          }
        } finally {
          if (prompt.idleTimer) clearTimeout(prompt.idleTimer);
          prompt.idleTimer = null;
          this.manager.setBusy(options.sessionId, false);
        }
      }).catch((error) => {
        if (!prompt.cancelRequested) emitError(error);
      }).finally(() => {
        if (activePrompt === prompt) activePrompt = null;
      });
      prompt.promise = task;
    };

    return {
      send,
      cancel: async () => {
        const preparing = activePrompt;
        if (preparing && !preparing.started) {
          preparing.cancelRequested = true;
          await preparing.promise;
          return;
        }
        await ready;
        const prompt = activePrompt;
        if (!prompt) return;
        prompt.cancelRequested = true;
        rpc.notify('session/cancel', { sessionId: externalSessionId });
        let timer: ReturnType<typeof setTimeout> | null = null;
        const confirmed = await Promise.race([
          prompt.promise.then(() => true),
          new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), this.cancelConfirmationTimeoutMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!confirmed) {
          closeTransport(true, true);
          await prompt.promise.catch(() => undefined);
          throw new Error(`${this.id.toUpperCase()}_CANCEL_UNCONFIRMED`);
        }
      },
      respondToInteraction: (requestId, result) => {
        rpc.respond(requestId, result);
        refreshPromptActivity();
        // 不发 server_request_resolved：本地回显会把刚点的授权误标成 resolved_elsewhere。
      },
      close: () => {
        if (closed) return;
        closeTransport(false, false);
      },
    };
  }

  private readUsage<T>(read: () => T): T | null {
    try { return read(); }
    catch {
      this.diagnostic('OPENCODE_USAGE_DATABASE_READ_FAILED');
      return null;
    }
  }

  private sumSteps(steps: OpenCodeHistoryRequest[], modelContextWindow: number | null): OpenCodeUsage | null {
    const usage: OpenCodeUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0, modelContextWindow };
    for (const step of steps) {
      const { input, output, cacheRead, reasoning, total } = normalizeOpenCodeStep(step);
      usage.inputTokens += input;
      usage.outputTokens += output;
      usage.cachedInputTokens += cacheRead;
      usage.reasoningOutputTokens += reasoning;
      usage.totalTokens += total;
    }
    return Number.isSafeInteger(usage.totalTokens) ? usage : null;
  }
}
