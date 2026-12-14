import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseBrowserTarget } from '../browser/proxy.js';
import { InteractivePage, type ToolOutput } from '../browser/interactive.js';
import { WindowSession } from '../browser/window.js';
import { DESKTOP_BROWSER_HANDOFF, desktopHandoffTimeoutMs } from '../browser/handoff-guidance.js';
import { deliverable } from '../messages/changed-files.js';
import type { EngineConnection, EngineConnectionOptions, EngineEvent } from './adapter.js';
import type { EngineId } from './types.js';
import { createEngineEventEmitter, matchesLiveTurn } from './events.js';
import { hostTools } from './host-tools.js';
import { startToolBridge } from './tool-bridge.js';

export type HostTarget = { browser: string } | { window: string } | { artifacts: true };

export function hostTarget(raw: string): HostTarget | undefined {
  const browser = /^\/浏览器[ \t]+(https:\/\/\S+)/i.exec(raw);
  if (browser) {
    const url = parseBrowserTarget(browser[1]);
    if (url) return { browser: url.href };
  }
  const window = /^\/桌面[ \t]+"([^"\x00-\x1f]{1,100})"(?=\s|$)/.exec(raw);
  if (window) return { window: window[1] };
  if (/^\/交付(?:\s|$)/.test(raw)) return { artifacts: true };
}

const argsSchema = z.object({
  action: z.enum(['snapshot','screenshot','fill','click','scroll','deliver']),
  id: z.number().int().positive().optional(), value: z.string().min(1).max(256).regex(/^[^\x00-\x1f]+$/).optional(),
  ticket: z.string().optional(),
}).strict();

class HostTurn {
  readonly ticket = randomUUID();
  private controller = new AbortController();
  private page?: InteractivePage;
  private window?: WindowSession;
  private pending?: { id: string; finish: (allow: boolean) => void };
  private busy = false;
  private artifacts = new Set<string>();
  turnId?: string;
  constructor(private target: HostTarget, private root: string | undefined,
    private emit: (event: EngineEvent, turn: string) => void) {}

  private confirm = (message: string): Promise<boolean> => {
    if (!this.turnId || this.controller.signal.aborted || this.pending || message.length > 450) return Promise.resolve(false);
    const id = 'relay-host-' + randomUUID();
    const turn = this.turnId;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending?.finish(false);
        this.emit({ type: 'server_request_resolved', requestId: id }, turn);
      }, desktopHandoffTimeoutMs).unref();
      this.pending = { id, finish: allow => { clearTimeout(timer); this.pending = undefined; resolve(allow); } };
      this.emit({ type: 'server_request', method: DESKTOP_BROWSER_HANDOFF, requestId: id,
        params: { title: '确认本次操作', message: message + '\n点「继续」仅允许此次操作。' } }, turn);
    });
  };

  answer(id: string, result: unknown) {
    if (!this.pending || this.pending.id !== id) throw new Error('确认已过期');
    this.pending.finish(!!result && typeof result === 'object' && 'decision' in result && result.decision === 'continue');
  }

  async run(raw: unknown, mcpSignal?: AbortSignal): Promise<ToolOutput> {
    const { action, id, value, ticket } = argsSchema.parse(raw);
    const signal = this.controller.signal;
    if (this.busy || !this.turnId || signal.aborted || mcpSignal?.aborted || (mcpSignal && ticket !== this.ticket)) throw new Error('not active');
    this.busy = true;
    const stop = () => this.close();
    mcpSignal?.addEventListener('abort', stop, { once: true });
    try {
      if (action === 'deliver') {
        if (!('artifacts' in this.target)) throw new Error('out of scope');
        const file = value && deliverable(this.root, value);
        if (!file || this.artifacts.size >= 20) throw new Error('invalid file');
        this.artifacts.add(file);
        return { text: '已登记交付文件 ' + file };
      }
      let output: ToolOutput;
      if ('browser' in this.target) {
        this.page ??= new InteractivePage(new URL(this.target.browser), this.confirm);
        output = await this.page.run(action, id, value);
      } else if ('window' in this.target) {
        this.window ??= new WindowSession(this.target.window, this.confirm, signal);
        output = await this.window.run(action, id, value);
      } else throw new Error('out of scope');
      signal.throwIfAborted();
      // Both protocol adapters turn a resolved call into a successful tool result.
      if (output.failed) throw new Error('not completed');
      return output;
    } finally {
      this.busy = false;
      mcpSignal?.removeEventListener('abort', stop);
    }
  }

  appendArtifacts(content: string) {
    const files = [...this.artifacts].filter(file => deliverable(this.root, file));
    if (!files.length || !content.trim()) return content;
    return content + '\n\n**交付文件**\n' + files.map(file => '- [' + file.replace(/[[\]\\]/g, '\\$&') +
      '](./' + file.split('/').map(p => encodeURIComponent(p).replace(/\(/g,'%28').replace(/\)/g,'%29')).join('/') + ')').join('\n');
  }

  close(discard = true) {
    this.controller.abort();
    this.page?.close();
    if (this.pending) {
      const { id, finish } = this.pending;
      finish(false);
      if (this.turnId) this.emit({ type: 'server_request_resolved', requestId: id }, this.turnId);
    }
    if (discard) this.artifacts.clear();
  }
}

/** The provider may reuse its connection. Authority and page handles never survive a turn. */
export function connectHostTools(engine: EngineId, options: EngineConnectionOptions,
  connect: (options: EngineConnectionOptions) => EngineConnection): EngineConnection {
  const mode = hostTools[engine].desktop;
  if (!mode || options.executionScope || !options.initialTurnOptions?.desktopBrowser || process.platform !== 'win32') return connect(options);
  let current: HostTurn | undefined;
  const emit = createEngineEventEmitter({ engineId: engine, emit: options.onEvent });
  const stop = () => { current?.close(); current = undefined; };
  const bridge = mode === 'mcp' ? startToolBridge(async (args, signal) => {
    if (!current) throw new Error('inactive');
    return current.run(args, signal);
  }) : undefined;
  const close = () => { stop(); bridge?.close(); };
  let connection: EngineConnection;
  try {
    connection = connect({
      ...options, ...(bridge ? { relayMcp: bridge.ready } : {}),
      onClosed() { close(); options.onClosed(); },
      onEvent(event) {
        const p = event.payload;
        if (current && matchesLiveTurn(event, current.turnId)) {
          if (p.type === 'turn_start') current.turnId = p.turnId;
          if (p.type === 'message_complete' && current.turnId === p.turnId) {
            event = { ...event, payload: { ...p, content: current.appendArtifacts(p.content) } };
            stop();
          } else if (p.type === 'turn_complete' && current.turnId === p.turnId) {
            // The engines close tools before emitting their final assistant message.
            current.close(false);
          } else if (p.type === 'error') stop();
        }
        options.onEvent(event);
      },
    });
  } catch (error) { close(); throw error; }
  return {
    send(content, turn) {
      stop();
      const scope = turn?.desktopBrowser;
      if (!turn || !scope?.target) return connection.send(content, turn);
      const target = scope.target;
      if ('browser' in target && !scope.targets.includes(target.browser)) return connection.send(content, turn);
      const active = new HostTurn(target, options.cwd, (event, externalTurnId) => {
        if (current === active) emit(event, { source: 'realtime', externalTurnId, eventId: randomUUID() });
      });
      current = active;
      try {
        if (bridge) connection.send(content + '\n【Relay 仅本轮工具 relay_host_action 的 ticket：' + active.ticket + '】', turn);
        else connection.send(content, { ...turn, desktopBrowser: { ...scope, execute: args => active.run(args) } });
      } catch (error) { stop(); throw error; }
    },
    respondToInteraction(id, result) {
      if (typeof id === 'string' && id.startsWith('relay-host-')) {
        if (!current) throw new Error('操作已结束');
        current.answer(id, result);
      } else connection.respondToInteraction(id, result);
    },
    ...(connection.steer ? { steer: connection.steer.bind(connection) } : {}),
    cancel() { stop(); return connection.cancel(); },
    close() { close(); connection.close(); },
  };
}
