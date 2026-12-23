import type { BrowserContext, Page } from 'playwright-core';
import { ensureBrowserProfile } from './profile.js';
import { startBrowserProxy } from './proxy.js';
import { findBrowserSite, type BrowserSiteProfile } from './sites.js';
import { desktopHandoffTimeoutMs, detectBrowserBlocker, type BrowserBlocker, type BrowserHandoffReason } from './handoff-guidance.js';
import { edgeExtensionConnected, EdgeTaskWindow } from './edge-extension.js';

export const browserModes = ['read', 'signed_in', 'handoff'] as const;
type BrowserMode = typeof browserModes[number];
type BrowserPhase = BrowserMode | 'check_sign_in';
export type BrowserResult = { status: 'read'; title: string; text: string }
  | { status: 'sign_in_required'; reason: BrowserBlocker }
  | { status: 'cancelled' | 'busy' | 'unavailable' | 'target_required' | 'manual_not_requested' | 'access_blocked' | 'page_changed' };
type WaitForOperator = (signal: AbortSignal, reason: BrowserHandoffReason) => Promise<boolean>;
export type RunBrowser = (target: URL, mode: BrowserMode, signal: AbortSignal, wait: WaitForOperator, owner?: string) => Promise<BrowserResult>;

const readMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const qrImageSelector = 'img[id*="qrcode" i], img[src*="qrcode" i], img[class*="qrcode" i], [id*="qrcode" i] :is(img,canvas,svg), [class*="qrcode" i] :is(img,canvas,svg)';
let desktopInUse = false;
const activeProfiles = new Set<string>();

function captureBrowserPage({ origin, qrSelector, siteQrSelector, authenticatedPathPrefix }: {
  origin: string; qrSelector: string; siteQrSelector?: string; authenticatedPathPrefix?: string;
}) {
  if (location.origin !== origin) return null;
  const headings = 'h1,h2,h3,[role="heading"]';
  const password = 'input[type="password"]';
  const username = 'input[autocomplete="username"],form input[type="email"]';
  const verification = 'iframe[title*="captcha" i],iframe[src*="captcha" i],iframe[title*="人机验证"],input[name*="captcha" i],input[aria-label*="验证码"]';
  const controls = [...document.querySelectorAll<HTMLElement>(`${headings},${password},${username},${qrSelector},${verification}`)]
    .filter(element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible');
  const qrControls = controls.filter(element => element.matches(qrSelector) && (!(element instanceof HTMLImageElement) || element.naturalWidth > 0));
  const siteQr = siteQrSelector ? qrControls.find(element => element.matches(siteQrSelector)) : undefined;
  const qr = siteQr ?? qrControls[0];
  if (authenticatedPathPrefix && !location.pathname.startsWith(authenticatedPathPrefix) && !(siteQrSelector ? siteQr : qr)) return null;
  return {
    title: document.title.trim().slice(0, 180),
    text: (document.body?.innerText.trim() ?? '').slice(0, 4000),
    evidence: {
      labels: [document.title.trim(), ...controls.filter(element => element.matches(headings)).slice(0, 60).map(element => element.innerText.trim().slice(0, 160))],
      authPath: /(?:^|\/)(?:login|signin|sign-in)(?:\/|$)/i.test(location.pathname),
      password: controls.some(element => element.matches(password)),
      username: controls.some(element => element.matches(username)),
      qr: Boolean(qr),
      siteLoginQr: Boolean(siteQr),
      qrAreaText: (qr?.parentElement?.parentElement?.innerText ?? '').slice(0, 400),
      verificationControl: controls.some(element => element.matches(verification)),
    },
  };
}

export async function readDesktopBrowserPage(page: Page, approvedOrigin: string, authenticatedPathPrefix?: string) {
  if (page.isClosed() || new URL(page.url()).origin !== approvedOrigin) return null;
  const siteQrSelector = findBrowserSite(approvedOrigin)?.loginQrSelector;
  const qrSelector = siteQrSelector ? `${qrImageSelector},${siteQrSelector}` : qrImageSelector;
  const query = { origin: approvedOrigin, qrSelector, siteQrSelector };
  const capture = () => page.evaluate(captureBrowserPage, query);
  let current: ReturnType<typeof captureBrowserPage> = null;
  if (authenticatedPathPrefix) {
    const ready = await page.waitForFunction(captureBrowserPage, { ...query, authenticatedPathPrefix },
      { polling: 150, timeout: 4_000 }).catch(() => undefined);
    if (ready) {
      try { current = await ready.jsonValue(); }
      finally { await ready.dispose().catch(() => {}); }
    }
  }
  if (page.isClosed()) return null;
  current ??= await capture();
  if (!current) return null;
  let blocker = detectBrowserBlocker(current.evidence);
  if (!current.text && !blocker) {
    await page.waitForFunction(() => Boolean(document.body?.innerText.trim()), undefined, { timeout: 4_000 }).catch(() => {});
    if (page.isClosed()) return null;
    current = await capture();
    if (!current) return null;
    blocker = detectBrowserBlocker(current.evidence);
  }
  return { title: current.title, text: current.text, blocker };
}

export function trackMainDocumentStatus(page: Page): () => number | undefined {
  const mainFrame = page.mainFrame();
  let status: number | undefined;
  page.on('response', response => {
    const request = response.request();
    const code = response.status();
    if (!request.isNavigationRequest() || request.resourceType() !== 'document' || [301, 302, 303, 307, 308].includes(code)) return;
    // Redirects can arrive before Playwright attaches an owning frame.
    try { if (request.frame() === mainFrame) status = code; } catch { /* No attached frame. */ }
  });
  return () => status;
}

const isAccessError = (status: number | undefined) => status === 401 || status === 403;

export function browserReadResult(contents: Awaited<ReturnType<typeof readDesktopBrowserPage>>, status: number | undefined, needsSignIn: boolean): BrowserResult {
  if (!contents) return { status: 'page_changed' };
  if (needsSignIn && contents.blocker) return { status: 'sign_in_required', reason: contents.blocker };
  if (isAccessError(status)) return { status: 'access_blocked' };
  if ((status !== undefined && (status < 200 || status >= 400)) || !contents.text) return { status: 'unavailable' };
  return { status: 'read', title: contents.title, text: contents.text };
}

export async function withEdgeContext<T>(visible: boolean, signal: AbortSignal, directory: string | undefined,
  work: (context: BrowserContext) => Promise<T>, busy: () => T, allowedHost?: string): Promise<T> {
  if (visible && desktopInUse) return busy();
  if (visible) desktopInUse = true;
  let proxy: Awaited<ReturnType<typeof startBrowserProxy>> | undefined;
  try {
    signal.throwIfAborted();
    proxy = await startBrowserProxy(allowedHost);
    const { chromium } = await import('playwright-core');
    signal.throwIfAborted();
    const launchOptions = {
      channel: 'msedge', headless: !visible, timeout: 15_000, chromiumSandbox: true,
      proxy: { server: proxy.url, bypass: '<-loopback>' },
      args: ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    };
    const contextOptions = { acceptDownloads: false, viewport: null, serviceWorkers: 'block' as const };
    const browser = directory ? null : await chromium.launch(launchOptions);
    const context = directory ? await chromium.launchPersistentContext(directory, { ...launchOptions, ...contextOptions }) : null;
    let closing: Promise<void> | undefined;
    const closeBrowser = () => closing ??= (browser?.close() ?? context!.close()).catch(() => {});
    const closeOnAbort = () => { void closeBrowser(); };
    signal.addEventListener('abort', closeOnAbort, { once: true });
    try {
      signal.throwIfAborted();
      return await work(context ?? await browser!.newContext(contextOptions));
    } finally {
      signal.removeEventListener('abort', closeOnAbort);
      await closeBrowser();
    }
  } finally {
    try { await proxy?.close(); }
    finally { if (visible) desktopInUse = false; }
  }
}

async function runBrowserPhase(target: URL, mode: BrowserPhase, signal: AbortSignal, wait: WaitForOperator, profile?: { directory: string; policy: BrowserSiteProfile }): Promise<BrowserResult> {
  const visible = mode === 'signed_in' || mode === 'handoff';
  try {
    return await withEdgeContext<BrowserResult>(visible, signal, profile?.directory, async activeContext => {
      let operatorActive = false;
      await activeContext.route('**/*', route => {
        const request = route.request();
        if (profile && request.isNavigationRequest() && !operatorActive) {
          if (!profile.policy.allowsNavigation(new URL(request.url()))) return route.abort();
        }
        return operatorActive || readMethods.has(request.method()) ? route.continue() : route.abort();
      });
      await activeContext.routeWebSocket('**/*', socket => { if (operatorActive) socket.connectToServer(); else void socket.close().catch(() => {}); });
      const page = activeContext.pages()[0] ?? await activeContext.newPage();
      const currentDocumentStatus = trackMainDocumentStatus(page);
      const response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      const initialStatus = response?.status();
      if (!response?.ok() && !isAccessError(initialStatus)) return { status: 'unavailable' };
      const readyPath = profile && target.pathname === profile.policy.landingPath && !isAccessError(initialStatus)
        ? profile.policy.authenticatedPathPrefix : undefined;
      let contents = await readDesktopBrowserPage(page, target.origin, readyPath);
      if (!contents) return { status: 'page_changed' };
      const handoffReason = mode === 'handoff' ? 'requested' : mode === 'signed_in' ? contents.blocker : null;
      if (handoffReason) {
        await page.bringToFront();
        const pageClosed = new AbortController();
        const onClose = () => pageClosed.abort();
        page.once('close', onClose);
        if (page.isClosed()) onClose();
        const operatorSignal = AbortSignal.any([signal, pageClosed.signal, AbortSignal.timeout(desktopHandoffTimeoutMs)]);
        operatorActive = true;
        try { if (!await wait(operatorSignal, handoffReason)) return { status: 'cancelled' }; }
        finally { operatorActive = false; page.off('close', onClose); }
        contents = await readDesktopBrowserPage(page, target.origin);
      }
      return browserReadResult(contents, currentDocumentStatus() ?? initialStatus, mode === 'signed_in' || mode === 'check_sign_in');
    }, () => ({ status: 'busy' }));
  } catch {
    return { status: signal.aborted ? 'cancelled' : 'unavailable' };
  }
}

async function withProfileLock<T>(directory: string, work: () => Promise<T>, busy: () => T): Promise<T> {
  const lock = directory.toLowerCase();
  if (activeProfiles.has(lock)) return busy();
  activeProfiles.add(lock);
  try {
    return await work();
  } finally {
    activeProfiles.delete(lock);
  }
}

export const runEdgeBrowser: RunBrowser = async (target, mode, signal, wait, owner) => {
  if (process.platform !== 'win32') return { status: 'unavailable' };
  if (edgeExtensionConnected(owner)) {
    const window = new EdgeTaskWindow(target, signal, owner);
    try {
      let result = mode === 'handoff' ? undefined : await window.read();
      const reason = mode === 'handoff' ? 'requested' : mode === 'signed_in' ? result?.blocker : null;
      if (reason) {
        const handoff = await window.handoff(handoffSignal => wait(handoffSignal, reason));
        if (handoff.status !== 'read') return handoff;
        result = handoff.page;
      }
      if (signal.aborted) return { status: 'cancelled' };
      return result ? browserReadResult(result, undefined, true) : { status: 'unavailable' };
    } finally { window.close(); }
  }
  const site = findBrowserSite(target.origin);
  const policy = mode === 'signed_in' ? site?.profile : undefined;
  const read = async (profile?: { directory: string; policy: BrowserSiteProfile }): Promise<BrowserResult> => {
    if (mode === 'signed_in') {
      const probe = await runBrowserPhase(target, 'check_sign_in', signal, wait, profile);
      if (probe.status !== 'sign_in_required') return probe;
    }
    return await runBrowserPhase(target, mode, signal, wait, profile);
  };
  if (!policy) return read();
  const directory = await ensureBrowserProfile(policy.directory).catch(() => undefined);
  if (!directory) return { status: 'unavailable' };
  return withProfileLock(directory, () => read({ directory, policy }), () => ({ status: 'busy' }));
};
