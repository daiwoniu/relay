import type { ElementHandle, Page } from 'playwright-core';
import { withEdgeContext } from './edge.js';
import { parseBrowserTarget } from './proxy.js';

export type Confirm = (message: string) => Promise<boolean>;
export type ToolOutput = { text: string; jpeg?: string; failed?: true };
export const unavailable = (): ToolOutput => ({ failed: true, text: '操作未完成，请重新检查目标或授权。' });

/** One isolated, same-origin page per authorized turn. Never expose arbitrary selectors or JS. */
export class InteractivePage {
  private readonly closeController = new AbortController();
  private page?: Promise<Page>;
  private refs = new Map<number, { element: ElementHandle; label: string }>();
  private sequence = 0;
  private timer?: NodeJS.Timeout;
  constructor(private readonly target: URL, private readonly confirm: Confirm,
    private readonly edge = withEdgeContext) {}

  close() {
    clearTimeout(this.timer);
    this.closeController.abort();
    this.refs.clear();
  }

  private open() {
    const signal = this.closeController.signal;
    return new Promise<Page>((resolve, reject) => {
      void this.edge<void>(false, signal, undefined, async context => {
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
        context.on('page', other => { if (other !== page) void other.close().catch(() => {}); });
        await context.routeWebSocket('**/*', socket => socket.close());
        await context.route('**/*', route => {
          const request = route.request();
          const url = parseBrowserTarget(request.url());
          return url?.origin === this.target.origin && ['GET','HEAD'].includes(request.method())
            ? route.continue() : route.abort();
        });
        const response = await page.goto(this.target.href, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        if (!response?.ok()) throw new Error('navigation failed');
        signal.throwIfAborted();
        resolve(page);
        await new Promise<void>(done => {
          signal.addEventListener('abort', () => done(), { once: true });
          page.once('close', () => done());
        });
      }, () => { throw new Error('busy'); }, this.target.hostname).catch(reject);
    });
  }

  private async describe(element: ElementHandle) {
    return element.evaluate(node => {
      if (!(node instanceof HTMLElement) || !node.isConnected || !node.getClientRects().length) return '';
      if (node instanceof HTMLInputElement && !['text','search','email','tel','url','button','submit','checkbox','radio'].includes(node.type)) return '';
      return [node.tagName, node.getAttribute('type'), node.getAttribute('aria-label'),
        node.getAttribute('placeholder'), node.innerText, node.getAttribute('href')]
        .filter(Boolean).join(' ').replace(/\s+/g,' ').slice(0,140);
    });
  }

  async run(action: string, id?: number, value?: string): Promise<ToolOutput> {
    const signal = this.closeController.signal;
    signal.throwIfAborted();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 5 * 60_000).unref();
    const page = await (this.page ??= this.open());
    const valid = () => !signal.aborted && parseBrowserTarget(page.url())?.origin === this.target.origin;
    if (!valid()) return unavailable();
    if (action === 'screenshot') {
      const jpeg = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 8000 });
      return valid() && jpeg.length < 2_000_000 ? { text: this.target.origin, jpeg: jpeg.toString('base64') } : unavailable();
    }
    if (action === 'scroll') await page.mouse.wheel(0, value === 'up' ? -600 : 600);
    if (action === 'click' || action === 'fill') {
      const ref = this.refs.get(id ?? -1);
      if (!ref || action === 'fill' && (!value || !/^(INPUT|TEXTAREA)\b/.test(ref.label))) return unavailable();
      const detail = action === 'fill' ? '填写 ' + value : '点击';
      if (!await this.confirm(this.target.origin + ' ' + detail + ' → ' + ref.label)
        || !valid() || await this.describe(ref.element) !== ref.label || !valid()) return unavailable();
      if (action === 'click') await ref.element.click({ timeout: 5000 });
      else await ref.element.fill(value!, { timeout: 5000 });
    }
    if (!valid()) return unavailable();
    for (const { element } of this.refs.values()) await element.dispose().catch(() => {});
    this.refs.clear();
    const labels: string[] = [];
    const elements = page.locator('a[href]:visible,button:visible,input:visible,textarea:visible,[role=button]:visible');
    const count = Math.min(50, await elements.count());
    for (let i = 0; i < count && valid(); i++) {
      const element = await elements.nth(i).elementHandle({ timeout: 750 });
      if (!element) continue;
      const label = await this.describe(element);
      if (!label) { await element.dispose(); continue; }
      this.refs.set(++this.sequence, { element, label });
      labels.push('[' + this.sequence + '] ' + label);
    }
    const text = await page.locator('body').evaluate(body => (body as HTMLElement).innerText.slice(0,6000));
    const title = (await page.title()).slice(0,300);
    return valid() ? { text: [this.target.origin, title, text, ...labels].join('\n') } : unavailable();
  }
}
