import { operatePage } from './page.js';

const tasks = new Map();
const revoked = new Set();
let socket;
let online = false;
let key;
let sequence = 0;
let commands = Promise.resolve();
const enqueue = run => { commands = commands.then(run).catch(() => {}); };
const saveTasks = () => chrome.storage.session.set({ tasks: [...tasks.values()] });

async function rules(task, protect) {
  const origin = task.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const tabIds = [task.tab];
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: task.rules,
    addRules: protect ? [
      { id: task.rules[0], priority: 1, action: { type: 'block' }, condition: { tabIds } },
      { id: task.rules[1], priority: 2, action: { type: 'allow' },
        condition: { tabIds, regexFilter: `^${origin}/`, requestMethods: ['get', 'head'],
          excludedResourceTypes: ['websocket', 'webtransport', 'ping'] } },
    ] : [],
  });
}

async function close(id) {
  const task = tasks.get(id);
  if (!task) return;
  tasks.delete(id);
  // Only remove the tab created by Relay. A user may have added other tabs to the window.
  await chrome.tabs.remove(task.tab).catch(() => {});
  await rules(task, false).catch(() => {});
  await saveTasks();
}

async function run(command, active) {
  const { task: id, action, url, control, value } = command;
  if (action === 'close') { await close(id); return true; }
  if (!active()) return;
  if (action === 'open') {
    if (tasks.has(id) || tasks.size >= 4) return;
    const target = new URL(url);
    if (target.protocol !== 'https:' || target.username || target.password || target.port) return;
    const window = await chrome.windows.create({ url: 'about:blank', focused: false, incognito: false, type: 'normal' });
    const tab = window.tabs?.[0] ?? (await chrome.tabs.query({ windowId: window.id }))[0];
    if (tab?.id == null) {
      await chrome.windows.remove(window.id).catch(() => {});
      return;
    }
    const task = { tab: tab.id, origin: target.origin, manual: command.manual === true, rules: [++sequence, ++sequence] };
    tasks.set(id, task);
    try {
      if (!task.manual) await rules(task, true);
      await saveTasks();
      if (!active()) { await close(id); return; }
      await chrome.tabs.update(task.tab, { url: target.href });
      return true;
    } catch (error) { await close(id); throw error; }
  }
  const task = tasks.get(id);
  if (!task) return;
  if (action === 'takeover' || action === 'resume') {
    const manual = action === 'takeover';
    if (task.manual === manual) return true;
    await rules(task, !manual);
    task.manual = manual;
    return true;
  }
  if (task.manual || !['snapshot', 'describe', 'click', 'fill', 'scroll'].includes(action)) return;
  let pageAction = action;
  for (let attempt = 0; attempt < 32 && active(); attempt++) {
    const tab = await chrome.tabs.get(task.tab);
    if (tab.status === 'complete' && active()) {
      const [execution] = await chrome.scripting.executeScript({
        target: { tabId: task.tab }, func: operatePage,
        args: [{ action: pageAction, control, value, origin: task.origin }],
      }).catch(() => []);
      if (execution?.result !== undefined) {
        if (pageAction === 'click' && execution.result.navigate) {
          const target = new URL(execution.result.navigate);
          if (target.origin !== task.origin || !active()) return;
          await chrome.tabs.update(task.tab, { url: target.href });
          pageAction = 'snapshot';
          continue;
        }
        if (pageAction === 'snapshot' && execution.result.blocker === null
          && attempt < 12 && !execution.result.text.trim()) {
          await new Promise(resolve => setTimeout(resolve, 250));
          continue;
        }
        return pageAction === 'describe'
          ? typeof execution.result === 'string' ? { title: '', text: execution.result, blocker: null } : undefined
          : execution.result;
      }
      if (pageAction !== 'snapshot') return;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

async function connect() {
  await ready;
  if (socket) return;
  ({ key } = await chrome.storage.local.get('key'));
  if (!key || socket) return;
  const client = new WebSocket('ws://127.0.0.1:9384/relay-edge');
  socket = client;
  let heartbeat;
  client.onopen = () => {
    client.send(key);
    heartbeat = setInterval(() => { if (client.readyState === WebSocket.OPEN) client.send('{}'); }, 20_000);
  };
  client.onmessage = ({ data }) => {
    const command = JSON.parse(data);
    if (command.ready) { if (socket === client) online = true; return; }
    if (!online || socket !== client) return;
    if (command.action === 'close') revoked.add(command.task);
    enqueue(async () => {
      if (socket !== client) return;
      let page;
      const active = () => socket === client && !revoked.has(command.task) && Date.now() < command.expiresAt;
      try { page = await run(command, active); } catch { /* Closed task or blocked browser operation. */ }
      if (command.action === 'close') revoked.delete(command.task);
      if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({
        id: command.id, ok: !!page, ...(page && page !== true ? { page } : {}),
      }));
    });
  };
  client.onclose = () => {
    clearInterval(heartbeat);
    if (socket !== client) return;
    socket = undefined;
    online = false;
    enqueue(async () => {
      for (const id of tasks.keys()) await close(id);
      revoked.clear();
    });
  };
}

chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'relay-edge') void connect(); });
chrome.tabs.onRemoved.addListener(tab => {
  const match = [...tasks].find(([, task]) => task.tab === tab);
  if (!match) return;
  const [id] = match;
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ closed: id }));
  enqueue(() => close(id));
});
chrome.storage.onChanged.addListener(changes => {
  if (!changes.key) return;
  key = changes.key.newValue;
  if (socket) socket.close();
  else void connect();
});
chrome.runtime.onMessage.addListener((request, sender, reply) => {
  if (request.action === 'status' && sender.id === chrome.runtime.id) {
    reply({ online, configured: !!key });
  }
});
async function initialize() {
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  const { tasks: abandoned = [] } = await chrome.storage.session.get('tasks');
  for (const task of abandoned) {
    await chrome.tabs.remove(task.tab).catch(() => {});
    await rules(task, false).catch(() => {});
  }
  await saveTasks();
  const current = await chrome.declarativeNetRequest.getSessionRules();
  sequence = Math.max(0, ...current.map(rule => rule.id));
  await chrome.alarms.create('relay-edge', { periodInMinutes: 0.5 });
}
const ready = initialize();
void ready.then(connect).catch(() => {});
