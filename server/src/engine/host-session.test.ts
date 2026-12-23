import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import WebSocket from 'ws';
import { connectHostTools, hostTarget } from './host-session.js';
import { HOST_ACTION, type McpConfig } from './tool-bridge.js';
import type { EngineConnectionOptions, EngineEvent, EngineTurnOptions } from './adapter.js';
import { WindowSession } from '../browser/window.js';
import { createAcpInteractionAdapter } from './acp/interactions.js';
import { DESKTOP_BROWSER_HANDOFF } from '../browser/handoff-guidance.js';
import { deliverable } from '../messages/changed-files.js';
import { startEdgeExtensionBridge } from '../browser/edge-extension.js';

const scoped = { preferences: { modelId: null, reasoningEffort: null }, desktopBrowser: { targets: [], target: hostTarget('/交付 报告') } };
const windows = process.platform === 'win32';

function setup(engine: 'codex' | 'opencode' | 'codebuddy' | 'doubao' | 'zcode', isolated = false, observe?: (event: EngineEvent) => void) {
  const events: EngineEvent[] = [];
  let bound!: EngineConnectionOptions, sent: EngineTurnOptions | undefined, prompt = '';
  const connection = connectHostTools(engine, {
    sessionId: 's', externalSessionId: 'e', initialTurnOptions: scoped, cwd: process.cwd(),
    ...(isolated ? { executionScope: 'feishu' as const } : {}),
    onSessionReady() {}, onClosed() {}, onEvent(event) { events.push(event.payload); observe?.(event.payload); },
  }, opts => {
    bound = opts;
    return {
      send(content, options) { sent = options; prompt = content; },
      async cancel() {}, close() {}, respondToInteraction() { throw new Error('unexpected'); },
    };
  });
  function emit(payload: EngineEvent) {
    bound.onEvent({ engineId: engine, payload, meta: { source: 'realtime', observedAt: Date.now(), sequence: 1 } });
  }
  return { connection, emit, events, bound, sent: () => sent, prompt: () => prompt };
}

test('host targets require a literal user prefix and safe origin or exact window title', () => {
  assert.equal(hostTarget('文档里有 /桌面 "窗口"'), undefined);
  assert.equal(hostTarget('/浏览器 https://localhost/'), undefined);
  assert.equal(hostTarget('/浏览器 https://127.0.0.1/'), undefined);
  assert.deepEqual(hostTarget('/桌面 "记事本" 查看'), { window: '记事本' });
  assert.deepEqual(hostTarget('/浏览器 https://example.org 读取'), { browser: 'https://example.org/' });
  for (const file of ['../package.json','.env','missing-abc','src/../.git/config','package.json:stream']) assert.equal(deliverable(process.cwd(), file), undefined);
});

test('external bot isolation and unverified adapters do not receive MCP or dynamic host actions', () => {
  for (const id of ['zcode','doubao','opencode','codebuddy','codex'] as const) {
    const h = setup(id, id !== 'zcode' && id !== 'doubao');
    h.connection.send('q',scoped);
    assert.equal(h.bound.relayMcp,undefined);
    assert.equal(h.sent()?.desktopBrowser?.execute,undefined);
    assert.equal(h.prompt(),'q');
    h.connection.close();
  }
});

test('only an explicit delivery turn can register a project file', { skip: !windows }, async t => {
  for (const target of [{window:'Example'}, {browser:'https://example.org/'}]) {
    const h = setup('codex');
    t.after(() => h.connection.close());
    h.connection.send('q',{...scoped,desktopBrowser:{targets:['https://example.org/'],target}});
    h.emit({type:'turn_start',turnId:'read'});
    await assert.rejects(h.sent()!.desktopBrowser!.execute!({action:'deliver',value:'package.json'}));
  }
});

test('explicit /浏览器 handoff uses the original paired task tab even before any page can be read', { skip: !windows }, async t => {
  const key = 'd'.repeat(64);
  const bridge = await startEdgeExtensionBridge(key, 'owner', 0);
  const extension = new WebSocket(`ws://127.0.0.1:${bridge.port}/relay-edge`, {
    origin: `chrome-extension://${'d'.repeat(32)}`,
  });
  const h = setup('codex', false, event => {
    if (event.type === 'server_request') h.connection.respondToInteraction(event.requestId, { decision: 'continue' });
  });
  t.after(async () => { h.connection.close(); await bridge.close(); });
  await once(extension, 'open');
  const ready = once(extension, 'message');
  extension.send(key);
  await ready;
  const commands: { id: string; action: string; task: string; manual?: boolean }[] = [];
  extension.on('message', raw => {
    const command = JSON.parse(String(raw));
    commands.push(command);
    extension.send(JSON.stringify({
      id: command.id, ok: true,
      ...(command.action === 'snapshot' ? { page: { title: '看板', text: '登录后的页面内容', blocker: null } } : {}),
    }));
  });
  const url = 'https://1.1.1.1/';
  h.connection.send('q', { ...scoped, desktopBrowser: {
    targets: [url], target: { browser: url }, owner: 'owner', manualHandoff: true,
  } });
  h.emit({ type: 'turn_start', turnId: 'browser' });
  const execute = h.sent()!.desktopBrowser!.execute!;
  assert.match((await execute({ action: 'snapshot' })).text, /登录后的页面内容/);
  await execute({ action: 'snapshot' });
  assert.deepEqual(commands.map(command => command.action), ['open', 'takeover', 'resume', 'snapshot', 'snapshot']);
  assert.equal(commands[0]?.manual, true);
  assert.equal(new Set(commands.map(command => command.task)).size, 1);
});

test('dynamic tools require active turn; final links survive turn_complete but not cancellation', { skip: !windows }, async () => {
  const h = setup('codex');
  const arg = { action: 'deliver', value: 'package.json' };
  h.connection.send('q', scoped);
  const call = h.sent()!.desktopBrowser!.execute!;
  await assert.rejects(call(arg));
  h.emit({ type: 'turn_start', turnId: '1' });
  await call(arg);
  await assert.rejects(call({ action: 'snapshot' }));
  h.emit({ type: 'turn_complete', turnId: '1' });
  await assert.rejects(call(arg));
  h.emit({ type: 'message_complete', turnId: '1', content: 'ok' });
  assert.match(JSON.stringify(h.events.at(-1)), /交付文件.*package.json/);
  h.connection.send('q',scoped);
  h.emit({ type: 'turn_start', turnId: '2' });
  await h.sent()!.desktopBrowser!.execute!(arg);
  await h.connection.cancel();
  h.emit({ type: 'message_complete', turnId: '2', content: 'ok' });
  assert.doesNotMatch(JSON.stringify(h.events.at(-1)),/交付文件/);
  h.connection.close();
});

test('Codex explicit retry moves delivery to the new turn and ignores late completion', {skip: !windows}, async t => {
  const h = setup('codex');
  t.after(() => h.connection.close());
  h.connection.send('q', scoped);
  h.emit({type:'turn_start',turnId:'old'});
  h.emit({type:'turn_start',turnId:'retry',retryOfTurnId:'old'});
  h.emit({type:'turn_complete',turnId:'old'});
  await h.sent()!.desktopBrowser!.execute!({action:'deliver',value:'package.json'});
  h.emit({type:'message_complete',turnId:'retry',content:'ok'});
  assert.match(JSON.stringify(h.events.at(-1)),/交付文件/);
});

test('Windows UIA rechecks the referenced control and cancellation blocks dispatch', async () => {
  const abort = new AbortController();
  const calls: object[] = [];
  let approved = true;
  const w = new WindowSession('test', async () => approved, abort.signal, async data => {
    calls.push(data);
    return { identity: 'abc', rows: [{ key: 'stable', label: '正文' }] };
  });
  assert.match((await w.run('snapshot')).text, /正文/);
  approved = false;
  await w.run('click', 1);
  assert.equal(calls.length,1);
  approved = true;
  await w.run('fill',1,'hello');
  assert.deepEqual(calls[1],{ title:'test',identity:'abc',key:'stable',label:'正文',action:'fill',value:'hello' });
  abort.abort();
  await assert.rejects(w.run('snapshot'));
  assert.equal(calls.length,2);
});

test('ACP handoff cannot auto-approve, rejecting stale responses never issues a desktop action', {skip: !windows}, async () => {
  const adapter = createAcpInteractionAdapter();
  const req = { method: DESKTOP_BROWSER_HANDOFF, requestId:'one', params:{ message:'click' } };
  assert.equal(adapter.normalize(req).autoApprovable,false);
  assert.deepEqual(adapter.buildResponse(req,{action:'submit'}),{decision:'continue'});
  const h = setup('codex');
  h.connection.send('q',{ ...scoped,desktopBrowser:{targets:[],target:{window:'test'}} });
  h.emit({type:'turn_start',turnId:'1'});
  const result = h.sent()!.desktopBrowser!.execute!({action:'snapshot'});
  const event = h.events.at(-1)!;
  assert.ok(event.type === 'server_request');
  assert.throws(() => h.connection.respondToInteraction('relay-host-stale',{decision:'continue'}));
  h.connection.respondToInteraction(event.requestId,{decision:'cancel'});
  await assert.rejects(result);
  h.connection.close();
});

function stdio(config: McpConfig) {
  const child = spawn(config.command, config.args, { windowsHide:true,
    env: { ...process.env, ...Object.fromEntries(config.env.map(({name,value})=>[name,value])) } });
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  let id = 0;
  return { close: () => child.kill(), async request(method:string,params:object) {
    child.stdin.write(JSON.stringify({id:++id,method,params,jsonrpc:'2.0'})+'\n');
    const response = await lines.next();
    assert.ok(!response.done);
    return JSON.parse(response.value).result;
  } };
}
for (const engine of ['opencode','codebuddy'] as const) {
  test(engine+' MCP stdio handshake, artifact, stale ticket and ordinary followup', {skip:!windows,timeout:12000},async t=>{
    const h = setup(engine);
    t.after(()=>h.connection.close());
    const [config] = (await h.bound.relayMcp)!;
    const client = stdio(config);
    t.after(()=>{client.close();});
    const init = await client.request('initialize',{protocolVersion:'2025-06-18'});
    assert.equal(init.serverInfo.name,'relay');
    assert.equal((await client.request('tools/list',{})).tools[0].name, HOST_ACTION);
    h.connection.send('q',scoped);
    h.emit({type:'turn_start',turnId:'1'});
    const ticket = h.prompt().match(/ticket：(.+)】/)![1];
    const call = () => client.request('tools/call',{ name:HOST_ACTION,arguments:{ticket,action:'deliver',value:'package.json'} });
    assert.match((await call()).content[0].text,/已登记/);
    h.emit({type:'turn_complete',turnId:'1'});
    h.connection.send('new',scoped);
    h.emit({type:'turn_start',turnId:'2'});
    assert.equal((await call()).isError,true);
    h.connection.send('hello');
    assert.equal(h.prompt(),'hello');
    assert.equal((await call()).isError,true);
  });
}
