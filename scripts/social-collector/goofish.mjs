import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CollectionError, withEdge } from './edge.mjs';

const origin = 'https://www.goofish.com';
const profile = fileURLToPath(new URL('../../.relay-dev/goofish-research-edge/', import.meta.url));
const edgePath = join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe');

function searchSnapshot() {
  const text = document.body?.innerText ?? '';
  if (/请完成安全验证|访问过于频繁|当前网络存在风险|非法访问|请使用正常浏览器访问闲鱼/.test(text) || /安全验证|访问受限/.test(document.title)) {
    return { status: 'access_restricted', items: [] };
  }
  if (/\/login(?:[/.]|$)/.test(location.pathname) || /请先登录后搜索|登录后查看搜索结果/.test(text)) {
    return { status: 'login_required', items: [] };
  }
  if (location.origin !== 'https://www.goofish.com' || location.pathname !== '/search') {
    return { status: 'source_unavailable', items: [] };
  }

  const items = new Map();
  for (const link of document.querySelectorAll('main a[href], a[href*="/item?"]')) {
    const url = new URL(link.href, location.href);
    const id = url.searchParams.get('id');
    if (!link.getClientRects().length || url.origin !== location.origin || url.pathname !== '/item' || !/^\d+$/.test(id ?? '')) continue;
    const lines = link.innerText.split('\n').map(line => line.trim()).filter(Boolean);
    const price = lines.join(' ').match(/[¥￥]\s*(\d[\d,]*(?:\s*\.\s*\d{1,2})?)/)?.[1]?.replace(/\s+/g, '') ?? null;
    const imageTitle = link.querySelector('img[alt]')?.alt.trim();
    const title = link.getAttribute('title')?.trim() || lines.find(line => /[\p{L}]/u.test(line) && !/^(?:已售|想要|包邮|闲鱼币|\d+人想要)/.test(line)) || imageTitle;
    if (!title || !price) continue;
    const wanted = lines.join(' ').match(/(\d+(?:\.\d+)?\s*[万千]?)\s*人想要/)?.[1] ?? null;
    items.set(id, { title: title.slice(0, 120), listedPriceCny: price, wanted, url: `${location.origin}/item?id=${id}` });
    if (items.size >= 8) break;
  }
  const status = items.size ? 'ok' : /没有找到相关|暂无搜索结果|未找到相关/.test(text) ? 'empty' : 'source_unavailable';
  return { status, items: [...items.values()] };
}

async function search(keyword) {
  const url = new URL('/search', origin);
  url.searchParams.set('q', keyword);
  return withEdge({ edgePath, profile }, browser => browser.withTab(async tab => {
    await tab.call('Page.navigate', { url: url.href });
    let result;
    for (let attempt = 0; attempt < 14; attempt++) {
      await sleep(500);
      result = await tab.evaluate(searchSnapshot);
      if (result.status !== 'source_unavailable') break;
    }
    return result;
  }));
}

async function main() {
  const { values } = parseArgs({ options: {
    login: { type: 'boolean' }, keyword: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('闲鱼网页抽样\n  node scripts/social-collector/goofish.mjs --login\n  node scripts/social-collector/goofish.mjs --keyword "论文排版"');
    return;
  }
  const keyword = values.keyword?.trim();
  if (Number(Boolean(values.login)) + Number(Boolean(keyword)) !== 1) throw new Error('请指定 --login 或 --keyword，二选一。');
  await realpath(edgePath);
  if (values.login) {
    const child = spawn(edgePath, [`--user-data-dir=${profile}`, '--no-first-run', '--new-window', `${origin}/login`], {
      detached: true, stdio: 'ignore', windowsHide: false,
    });
    await once(child, 'spawn');
    child.unref();
    console.log('已请求打开闲鱼专用 Edge 登录窗口。登录完成后关闭该专用窗口，即可开始搜索。');
    return;
  }
  const result = await search(keyword);
  console.log(JSON.stringify({ keyword, ...result }, null, 2));
  if (result.status !== 'ok' && result.status !== 'empty') process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  const status = error instanceof CollectionError ? error.status : 'error';
  const message = status === 'profile_missing'
    ? '闲鱼专用浏览器尚未初始化，请先用 --login 打开登录窗口。'
    : error.message;
  console.error(JSON.stringify({ status, message }));
  process.exitCode = 1;
}
