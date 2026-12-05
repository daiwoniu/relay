import { setTimeout as sleep } from 'node:timers/promises';
import { browserSearchUrl } from '../../server/src/news/sources/browser-search-url.ts';
import { CollectionError } from './edge.mjs';
import { nextWechatPage, parseWechat as parseWechatSearch, WechatSearchError, wechatSearchUrl } from '../../server/src/news/sources/wechat-search-parser.ts';

const readable = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const firstText = (...values) => values.map(readable).find(Boolean) ?? null;

function count(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = typeof value === 'string' && value.replaceAll(',', '').trim().match(/^(\d+(?:\.\d+)?)\s*([万亿wWkK])?$/);
  if (!match) return null;
  const factor = { 万: 10000, 亿: 100000000, w: 10000, k: 1000 }[match[2]?.toLowerCase()] ?? 1;
  return Math.round(Number(match[1]) * factor);
}

function time(value) {
  if (value == null || value === '') return null;
  const numeric = Number(value);
  const date = Number.isFinite(numeric) ? new Date(numeric < 1e12 ? numeric * 1000 : numeric) : new Date(value);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 2000 ? date.toISOString() : null;
}

function pageState() {
  const content = document.body?.innerText.slice(0, 8000) ?? '';
  const title = document.title;
  if (/验证码中间页|安全限制|访问受限/.test(title) || /当前网络存在风险|IP at risk|请完成安全验证|访问过于频繁/.test(content)) return 'access_restricted';
  if (/\/login(?:\/|$)/.test(location.pathname) || /登录后查看搜索结果|登录后即可搜索更多|请先登录后搜索/.test(content)) return 'login_required';
  if (/没有找到相关|暂无搜索结果|无相关结果|未找到相关/.test(content)) return 'empty';
  return 'unknown';
}

function notesSnapshot() {
  if (location.hostname !== 'www.xiaohongshu.com' || location.pathname !== '/search_result') return [];
  const notes = [...document.querySelectorAll('section.note-item[data-note-id]')].flatMap((card) => {
    const id = card.dataset.noteId;
    if (!/^[a-f\d]{24}$/i.test(id)) return [];
    const text = (selector) => card.querySelector(selector)?.textContent?.trim() || null;
    const cover = card.querySelector('.cover img');
    const title = text('a.title, .title') || cover?.alt?.trim() || null;
    const coverUrl = cover?.currentSrc || cover?.src;
    const notePaths = ['/explore/' + id, '/search_result/' + id, '/discovery/item/' + id];
    const href = [...card.querySelectorAll('a[href]')].map((link) => new URL(link.href, location.href))
      .find((url) => url.origin === location.origin && !url.username && !url.password
        && notePaths.includes(url.pathname) && url.searchParams.has('xsec_token'))?.href;
    const author = card.querySelector('.author-wrapper, a.author, a[href^="/user/profile/"]');
    return [{ id, title, href, description: text('.note-desc, .note-description, [data-testid="note-description"]'),
      media: coverUrl?.startsWith('https://') ? [{ url: coverUrl, kind: 'image' }] : [],
      author: author?.querySelector('.name')?.textContent?.trim() || author?.textContent?.trim() || null,
      publishedLabel: card.querySelector('time[datetime]')?.getAttribute('datetime') || text('.time, .date'),
      likes: text('.like-wrapper .count, .like-wrapper'),
      kind: card.querySelector('.play-icon') ? 'video' : 'note' }];
  });
  return notes;
}

function scrollNotes() {
  let container = document.querySelector('section.note-item')?.parentElement;
  while (container && container !== document.body) {
    if (/auto|scroll/.test(getComputedStyle(container).overflowY) && container.scrollHeight > container.clientHeight + 2) {
      container.scrollBy(0, Math.max(300, Math.floor(container.clientHeight * 0.86)));
      return;
    }
    container = container.parentElement;
  }
  window.scrollBy(0, Math.max(300, Math.floor(innerHeight * 0.86)));
}

function failure(status, label) {
  const explanations = { access_restricted: '网页要求安全验证', login_required: '专用浏览器会话需要重新登录', source_unavailable: '未收到可解析的搜索结果' };
  return new CollectionError(status, `${label}：${explanations[status]}`);
}

function noteDetail(id) {
  const notePaths = ['/explore/' + id, '/search_result/' + id, '/discovery/item/' + id];
  if (location.origin !== 'https://www.xiaohongshu.com' || !notePaths.includes(location.pathname)) return null;
  const root = document.querySelector('#noteContainer, .note-container') ?? document;
  const text = (selector) => root.querySelector(selector)?.textContent?.trim() || null;
  const meta = (selector) => document.querySelector(selector)?.getAttribute('content')?.trim() || null;
  const metaTitle = meta('meta[property="og:title"]');
  const metaDescription = meta('meta[property="og:description"]');
  const title = text('#detail-title, .note-content .title') || (metaTitle && !/^小红书(?:$|\s*[-–—])/.test(metaTitle) ? metaTitle : null);
  const description = text('#detail-desc, .note-content .desc')
    || (title && metaDescription && !/^小红书[，, ]/.test(metaDescription) ? metaDescription : null);
  const publishedLabel = meta('meta[property="article:published_time"]')
    || root.querySelector('time[datetime]')?.getAttribute('datetime') || text('.bottom-container .date, .note-content .date');
  const video = root.querySelector('video');
  const videoSource = video?.querySelector('source');
  const videoUrl = [video?.currentSrc, video?.src, videoSource?.src, meta('meta[property="og:video:secure_url"]'),
    meta('meta[property="og:video"]')].find((url) => url?.startsWith('https://'));
  const images = [...root.querySelectorAll('.media-container img, .swiper-slide img')].slice(0, 11)
    .map((image) => image.currentSrc || image.src).filter((url) => url?.startsWith('https://'));
  const media = [...(videoUrl ? [{ url: videoUrl, kind: 'video' }] : []),
    ...images.map((url) => ({ url, kind: 'image' }))];
  return { title, description, publishedLabel, media };
}

function noteText(item) {
  const clean = (value) => value?.replace(/\s+/g, ' ').trim() || null;
  const description = clean(item.description);
  const title = clean(item.title);
  const excerpt = description && description !== title ? description : null;
  return { title: title ?? excerpt?.slice(0, 80) ?? null, description: excerpt?.slice(0, 280) ?? null };
}

export async function collectXiaohongshu(tab, keyword, scrolls, signal, detailLimit = 0) {
  await tab.call('Page.navigate', { url: browserSearchUrl('xiaohongshu', keyword).href });
  const items = new Map();
  const finish = (status) => ({
    items: [...items.values()].flatMap(({ href: _href, ...item }) => {
      const content = noteText(item);
      const body = item.description?.trim() || '';
      const snapshot = body || item.media?.length || item.kind === 'video' ? {
        body: body.slice(0, 48000), partial: !item.detailRead || body.length > 48000 || (item.kind === 'video' && !item.media?.some((entry) => entry.kind === 'video')),
        media: item.media, ...(item.kind === 'video' ? { videoExpected: true } : {}),
      } : undefined;
      const { media: _media, detailRead: _detailRead, ...publicItem } = item;
      return content.title ? [{ ...publicItem, ...content, ...(snapshot ? { snapshot } : {}) }] : [];
    }),
    ...(status ? { warning: failure(status, '小红书').message, incomplete: true, interruptionStatus: status } : {}),
  });
  const read = async () => {
    const cards = await tab.evaluate(notesSnapshot);
    for (const card of cards) {
      const previous = items.get(card.id);
      items.set(card.id, { ...card, title: card.title ?? previous?.title, description: card.description ?? previous?.description,
        href: card.href ?? previous?.href, publishedLabel: card.publishedLabel ?? previous?.publishedLabel,
        media: card.media.length ? card.media : previous?.media,
        likes: count(card.likes), url: `https://www.xiaohongshu.com/explore/${card.id}` });
    }
  };

  for (let tick = 0; tick < 18 && !items.size; tick++) {
    await sleep(480, undefined, { signal });
    const state = await tab.evaluate(pageState);
    if (state === 'login_required' || state === 'access_restricted') throw failure(state, '小红书');
    await read();
    if (state === 'empty' && !items.size) return { items: [] };
  }
  if (!items.size) throw failure('source_unavailable', '小红书');

  for (let index = 0; index < scrolls; index++) {
    await tab.evaluate(scrollNotes);
    await sleep(950, undefined, { signal });
    await read();
    const state = await tab.evaluate(pageState);
    if (state === 'login_required' || state === 'access_restricted') {
      return finish(state);
    }
  }
  const missingCoreFields = (item) => {
    const content = noteText(item);
    return !content.description || !item.publishedLabel || !item.title
      || (item.kind === 'video' && !item.media?.some(({ kind }) => kind === 'video'));
  };
  const needsDetail = [...items.values()].sort((left, right) => Number(missingCoreFields(right)) - Number(missingCoreFields(left)));
  try {
    for (const item of needsDetail.slice(0, detailLimit)) {
      await tab.call('Page.navigate', { url: item.href ?? item.url });
      for (let tick = 0; tick < 3; tick++) {
        await sleep(450, undefined, { signal });
        const state = await tab.evaluate(pageState);
        if (state === 'login_required' || state === 'access_restricted') return finish(state);
        const detail = await tab.evaluate(noteDetail, item.id);
        if (!detail) continue;
        if (detail.title) item.title = detail.title.replace(/\s*[-–—]\s*小红书$/, '');
        if (detail.description) item.description = detail.description;
        if (detail.description || detail.media.length) item.detailRead = true;
        const hasVideo = detail.media.some(({ kind }) => kind === 'video');
        if (hasVideo) item.kind = 'video';
        if (detail.media.length) {
          const combined = [...detail.media, ...(item.media ?? [])];
          item.media = [...new Map(combined.map((entry) => [entry.url, entry])).values()];
        }
        if (detail.publishedLabel && !/^编辑于/.test(detail.publishedLabel)) item.publishedLabel = detail.publishedLabel;
        if (detail.description && detail.publishedLabel && (item.kind !== 'video' || hasVideo)) break;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    return finish('source_unavailable');
  }
  return finish();
}

export function parseKuaishou(envelope) {
  const data = envelope?.data ?? envelope;
  if (data?.result === 400002) throw failure('access_restricted', '快手');
  if (data?.result !== 1 || !Array.isArray(data.feeds)) throw failure('source_unavailable', '快手');
  const items = new Map();
  for (const feed of data.feeds) {
    const { photo, author } = feed ?? {};
    const id = firstText(photo?.id, photo?.photoId);
    if (!id || !/^[a-z\d_-]+$/i.test(id)) continue;
    items.set(id, {
      id,
      title: firstText(photo.caption, photo.title),
      author: firstText(author?.name, author?.userName, author?.nickname),
      publishedAt: time(photo.timestamp ?? photo.createTime),
      likes: count(photo.likeCount ?? photo.realLikeCount),
      comments: count(photo.commentCount),
      durationMs: count(photo.duration),
      url: `https://www.kuaishou.com/short-video/${id}`,
      snapshot: {
        body: typeof photo.caption === 'string' ? photo.caption.slice(0, 48000) : '',
        partial: !photo.photoUrl || String(photo.caption ?? '').length > 48000,
        media: typeof photo.photoUrl === 'string' ? [{ url: photo.photoUrl, kind: 'video' }] : [], videoExpected: true,
      },
    });
  }
  if (data.feeds.length && !items.size) throw new CollectionError('source_unavailable', '快手响应有数据，但作品 ID 字段未能识别。');
  return { items: [...items.values()], pagination: { cursor: data.pcursor ?? null, fetchedBatches: 1 } };
}

export async function collectKuaishou(tab, keyword, signal) {
  const ids = new Set();
  let response;
  let responseError;
  tab.listen((event, params) => {
    if (event === 'Network.responseReceived' && /^https:\/\/www\.kuaishou\.com\/rest\/v\/search\/feed(?:\?|$)/.test(params.response.url)) {
      ids.add(params.requestId);
    }
    if (event !== 'Network.loadingFinished' || !ids.delete(params.requestId)) return;
    void tab.call('Network.getResponseBody', { requestId: params.requestId }).then((value) => {
      const body = value.base64Encoded ? Buffer.from(value.body, 'base64').toString('utf8') : value.body;
      response = parseKuaishou(JSON.parse(body));
    }).catch((error) => { responseError = error; });
  });
  await tab.call('Network.enable', { maxTotalBufferSize: 4_000_000, maxResourceBufferSize: 1_000_000 });
  await tab.call('Page.navigate', { url: browserSearchUrl('kuaishou', keyword).href });
  for (let tick = 0; tick < 24; tick++) {
    await sleep(450, undefined, { signal });
    if (response) return response;
    if (responseError instanceof CollectionError) throw responseError;
    if (responseError) throw failure('source_unavailable', '快手');
    const state = await tab.evaluate(pageState);
    if (state === 'login_required' || state === 'access_restricted') throw failure(state, '快手');
  }
  throw failure('source_unavailable', '快手');
}

function douyinSnapshot() {
  if (location.hostname !== 'www.douyin.com' || !location.pathname.startsWith('/search/')) return [];
  const items = [];
  for (const link of document.querySelectorAll('a[href]')) {
    const url = new URL(link.href, location.href);
    const id = url.hostname === location.hostname && /^\/video\/(\d+)\/?$/.exec(url.pathname)?.[1];
    if (!id) continue;
    const card = link.closest('li, article, [data-e2e="search-result-item"]') ?? link;
    const caption = card.querySelector('[data-e2e="search-result-desc"], h2, h3, h4');
    const title = caption?.textContent?.trim() || link.getAttribute('title')?.trim()
      || link.querySelector('img[alt]')?.getAttribute('alt')?.trim() || link.textContent?.trim();
    if (!title) continue;
    const author = card.querySelector('a[href*="/user/"], [data-e2e="search-result-author"]');
    const video = card.querySelector('video');
    const mediaUrl = video?.currentSrc || video?.src;
    items.push({ id, title, author: author?.textContent?.trim() || null,
      publishedAt: card.querySelector('time[datetime]')?.getAttribute('datetime') ?? null,
      url: url.origin + '/video/' + id,
      snapshot: { body: mediaUrl ? title : '', partial: !mediaUrl?.startsWith('https://'), videoExpected: true,
        media: mediaUrl?.startsWith('https://') ? [{ url: mediaUrl, kind: 'video' }] : [] } });
    if (items.length >= 100) break;
  }
  return items;
}

export async function collectDouyin(tab, keyword, signal) {
  await tab.call('Page.navigate', { url: browserSearchUrl('douyin', keyword).href });
  for (let tick = 0; tick < 20; tick++) {
    await sleep(450, undefined, { signal });
    const state = await tab.evaluate(pageState);
    if (state === 'login_required' || state === 'access_restricted') throw failure(state, '抖音');
    const cards = await tab.evaluate(douyinSnapshot);
    if (cards.length) return { items: [...new Map(cards.map((card) => [card.id, card])).values()] };
    if (state === 'empty') return { items: [] };
  }
  throw failure('source_unavailable', '抖音');
}

export function parseWechat(html, pageUrl) {
  try {
    return parseWechatSearch(html, pageUrl);
  } catch (error) {
    if (error instanceof WechatSearchError) throw new CollectionError(error.status, error.message);
    throw error;
  }
}

export async function collectWechat(keyword, pages) {
  const items = new Map();
  let fetchedPages = 0;
  let url = wechatSearchUrl(keyword);
  const visited = new Set();
  while (url && fetchedPages < pages && !visited.has(url.href)) {
    visited.add(url.href);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { Accept: 'text/html,application/xhtml+xml' } });
      if (!response.ok) throw failure([403, 429].includes(response.status) ? 'access_restricted' : 'source_unavailable', '搜狗微信搜索');
      const html = await response.text();
      const rows = parseWechat(html, response.url);
      fetchedPages++;
      const previous = items.size;
      for (const row of rows) items.set(JSON.stringify([row.title, row.author, row.publishedAt ?? row.publishedLabel]), row);
      url = nextWechatPage(html, response.url);
      if (items.size === previous) break;
      if (url && fetchedPages < pages) await sleep(550);
    } catch (error) {
      if (!items.size) throw error;
      return { items: [...items.values()], fetchedPages, incomplete: true,
        warning: error instanceof CollectionError ? error.message : '搜狗后续页请求失败' };
    }
  }
  return { items: [...items.values()], fetchedPages, nextPageListed: Boolean(url && !visited.has(url.href)) };
}
