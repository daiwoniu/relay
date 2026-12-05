export type BrowserBlocker = 'qr_login' | 'sign_in' | 'security_check';
export type BrowserHandoffReason = BrowserBlocker | 'requested';
export const DESKTOP_BROWSER_HANDOFF = 'relay/browser/handoff';
export const desktopHandoffTimeoutMs = 4 * 60_000;

export function isDesktopHandoff(details: Record<string, unknown>): boolean {
  return details.interactionKind === 'user_input' && details.method === DESKTOP_BROWSER_HANDOFF;
}

export function parseDesktopActionGuidance(value: unknown) {
  if (!value || typeof value !== 'object' || !('title' in value) || !('instructions' in value)
    || Object.keys(value).some(key => key !== 'title' && key !== 'instructions')) return null;
  const { title, instructions } = value;
  if (typeof title !== 'string' || !title.trim() || title.length > 70
    || typeof instructions !== 'string' || !instructions.trim() || instructions.length > 320) return null;
  const clean = (text: string) => text.replace(/[\s\u0000-\u001f]+/g, ' ')
    .replace(/\b(?:https?:\/\/\S+|[a-f0-9]{24,})\b/gi, '[已隐藏]')
    .replace(/\b(?:appsecret|access[_-]?token|api[_-]?key|password)\s*[:=：]\s*[^\s，。；]+/gi, '[已隐藏]').trim();
  const action = clean(instructions);
  return {
    title: clean(title),
    message: `在运行 Relay 的 Windows 上操作。${action}${/[。！？.!?]$/.test(action) ? '' : '。'}完成后在 Relay 点「继续」，无法完成可点「取消」。`,
  };
}

interface BlockerEvidence {
  labels: readonly string[];
  authPath: boolean;
  password: boolean;
  username: boolean;
  qr: boolean;
  siteLoginQr?: boolean;
  qrAreaText: string;
  verificationControl: boolean;
}

export function detectBrowserBlocker(evidence: BlockerEvidence): BrowserBlocker | null {
  const signInLabel = evidence.labels.some(label => /^(?:登录|立即登录|重新登录|账号登录|账户登录|登录(?:你的|您的)?(?:账号|账户)|sign in(?: to .{1,80})?|log in(?: to .{1,80})?|login)(?:\s*[|·–—-].*)?$/i.test(label));
  const securityLabel = evidence.labels.some(label => /安全验证|人机验证|安全检查|verify (?:that )?you are human|security check|captcha verification/i.test(label));
  if (evidence.verificationControl && (securityLabel || signInLabel || evidence.authPath)) return 'security_check';
  const qrAction = /(?:扫码|扫一扫|扫描二维码)\s*(?:即可)?\s*登录|登录[^\n]{0,20}(?:扫码|扫一扫|扫描二维码)|scan (?:the |a )?qr code to (?:sign|log) in/i;
  if (evidence.qr && (evidence.siteLoginQr || qrAction.test(evidence.qrAreaText)
    || evidence.labels.some(label => /^(?:扫码|扫一扫|扫描二维码)\s*登录$/i.test(label)))) return 'qr_login';
  if ((evidence.password && (evidence.authPath || signInLabel)) || (evidence.username && signInLabel)) return 'sign_in';
  return null;
}

export function browserManualHandoffRequested(content: string): boolean {
  const request = /让我(?:来)?(?:手动)?(?:接手|操作)|我(?:想|要|来)(?:手动)?接手|把(?:页面|浏览器|Edge)交给我|let me (?:manually )?take over|hand (?:the browser|it) over to me/i;
  const condition = /不要|不用|无需|不必|别让我|非必要|有必要|有需要|必要时|需要时|如果|除非|只有|unless|only if|do not|don't/i;
  return content.split(/[。！？!?；;\n]+/).some(sentence => request.test(sentence) && !condition.test(sentence));
}

export function browserHandoffGuidance(reason: BrowserHandoffReason, host: string, action?: string) {
  const guidance = {
    qr_login: { title: '请扫码登录', action: '用手机扫描页面上的登录二维码，等 Edge 显示已登录的页面。' },
    sign_in: { title: '请完成网站登录', action: '在页面上的登录表单完成登录，等 Edge 显示已登录的页面。' },
    security_check: { title: '请完成安全验证', action: '按 Edge 页面上的验证提示完成检查，等验证界面消失。' },
    requested: { title: '已按你的要求打开 Edge', action: '点一下网页空白处，确认你可以操作这个页面。' },
  }[reason];
  const instruction = action && (/[。！？.!?]$/.test(action) ? action : `${action}。`);
  return { title: guidance.title, message: `在运行 Relay 的 Windows 上，找到已打开的 ${host} 页面。${instruction || guidance.action}保留原标签页，在 Relay 点「继续」。` };
}
