import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { resolveBrowserConnect } from './proxy.js';
import { desktopHandoffTimeoutMs } from './handoff-guidance.js';

export const edgeExtensionPort = 9384;
const commandTimeoutMs = 22_000;
const keyPattern = /^[a-f0-9]{64}$/;
const replySchema = z.object({
  id: z.string(), ok: z.boolean(),
  page: z.object({
    title: z.string().max(180), text: z.string().max(14000),
    blocker: z.enum(['sign_in', 'qr_login', 'security_check']).nullable(),
  }).optional(),
});
type Reply = z.infer<typeof replySchema>;
type PageAction = 'snapshot' | 'describe' | 'click' | 'fill' | 'scroll';
type EdgeTaskAction = 'open' | PageAction | 'takeover' | 'resume' | 'close';
type Command = { task: string; action: EdgeTaskAction; url?: string; manual?: boolean; control?: number; value?: string };
type HandoffResult = { status: 'read'; page: NonNullable<Reply['page']> }
  | { status: 'cancelled' | 'unavailable' | 'page_changed' };

let connected: WebSocket | undefined;
let pairedOwner: string | undefined;
const requests = new Map<string, (reply?: Reply) => void>();
const windows = new Map<string, (client: WebSocket) => void>();

export function edgeExtensionConnected(owner: string | undefined) {
  return !!owner && owner === pairedOwner && connected?.readyState === WebSocket.OPEN;
}

export async function startEdgeExtensionBridge(key: string, owner: string, port = edgeExtensionPort) {
  if (!keyPattern.test(key) || !owner.trim()) throw new Error('INVALID_EDGE_EXTENSION_PAIRING');
  const server = createServer((_request, response) => response.writeHead(404).end());
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 96 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const address = server.address();
    if (!address || typeof address === 'string' || request.url !== '/relay-edge'
      || request.headers.host !== `127.0.0.1:${address.port}`
      || !/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? '')) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, client => sockets.emit('connection', client));
  });
  sockets.on('connection', client => {
    const timer = setTimeout(() => client.close(1008), 3000).unref();
    client.on('error', () => client.terminate());
    client.once('message', message => {
      clearTimeout(timer);
      const candidate = message.toString();
      if (candidate.length !== key.length || !keyPattern.test(candidate)
        || !timingSafeEqual(Buffer.from(key), Buffer.from(candidate)) || connected) {
        client.close(1008);
        return;
      }
      connected = client;
      client.send(JSON.stringify({ ready: true }));
      client.on('message', raw => {
        try {
          const message = JSON.parse(raw.toString());
          if (typeof message?.closed === 'string') windows.get(message.closed)?.(client);
          const parsed = replySchema.safeParse(message);
          if (parsed.success) requests.get(parsed.data.id)?.(parsed.data);
        } catch { /* Ignore invalid extension messages. */ }
      });
    });
    client.once('close', () => {
      clearTimeout(timer);
      if (connected !== client) return;
      connected = undefined;
      for (const finish of requests.values()) finish();
      for (const windowClosed of windows.values()) windowClosed(client);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('EDGE_EXTENSION_ADDRESS_UNAVAILABLE');
  pairedOwner = owner;
  const close = async () => {
    pairedOwner = undefined;
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return { port: address.port, close };
}

function send(client: WebSocket, command: Command, signal?: AbortSignal): Promise<Reply | undefined> {
  if (client.readyState !== WebSocket.OPEN || signal?.aborted) return Promise.resolve(undefined);
  const id = randomUUID();
  return new Promise(resolve => {
    const stop = () => finish();
    const finish = (reply?: Reply) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      requests.delete(id);
      resolve(reply);
    };
    const timer = setTimeout(stop, commandTimeoutMs).unref();
    requests.set(id, finish);
    signal?.addEventListener('abort', stop, { once: true });
    client.send(JSON.stringify({ ...command, id, expiresAt: Date.now() + commandTimeoutMs }), error => { if (error) finish(); });
  });
}

export class EdgeTaskWindow {
  private readonly task = randomUUID();
  private readonly client: WebSocket | undefined;
  private opened = false;
  private opening?: Promise<boolean>;
  private readonly lifecycle = new AbortController();
  readonly closedSignal = this.lifecycle.signal;
  private readonly stop = () => this.close();

  constructor(private readonly target: URL, private readonly signal: AbortSignal, owner: string | undefined) {
    this.client = edgeExtensionConnected(owner) ? connected : undefined;
    if (!this.client || signal.aborted) {
      this.lifecycle.abort();
      return;
    }
    signal.addEventListener('abort', this.stop, { once: true });
    windows.set(this.task, client => { if (client === this.client) this.close(); });
  }

  private async open(client: WebSocket, manual: boolean) {
    if (!await resolveBrowserConnect(this.target.hostname + ':443').catch(() => null) || this.closedSignal.aborted) return false;
    this.opened = true;
    const reply = await send(client, { task: this.task, action: 'open', url: this.target.href, manual }, this.closedSignal);
    if (reply?.ok) return true;
    this.close();
    return false;
  }

  private async request(action: PageAction | 'takeover' | 'resume', control?: number, value?: string) {
    if (!this.client || this.closedSignal.aborted) return;
    this.opening ??= this.open(this.client, action === 'takeover');
    if (!await this.opening) return;
    const reply = await send(this.client, { task: this.task, action, control, value }, this.closedSignal);
    if (reply?.ok) return reply;
  }

  async read(action: PageAction = 'snapshot', control?: number, value?: string) {
    return (await this.request(action, control, value))?.page;
  }

  async handoff(wait: (signal: AbortSignal) => Promise<boolean>): Promise<HandoffResult> {
    if (!await this.request('takeover')) return { status: 'unavailable' };
    const signal = AbortSignal.any([this.closedSignal, AbortSignal.timeout(desktopHandoffTimeoutMs)]);
    try {
      if (!await wait(signal) || signal.aborted) {
        this.close();
        return { status: 'cancelled' };
      }
      if (await this.request('resume')) {
        const page = await this.read();
        if (page) return { status: 'read', page };
      }
      this.close();
      return { status: 'page_changed' };
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    if (this.closedSignal.aborted) return;
    this.lifecycle.abort();
    windows.delete(this.task);
    this.signal.removeEventListener('abort', this.stop);
    if (this.opened && this.client) void send(this.client, { task: this.task, action: 'close' });
  }
}
