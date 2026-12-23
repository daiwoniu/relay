export function operatePage({ action, control, value, origin }) {
  if (location.origin !== origin) return;
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const label = node => {
    const labelledBy = (node.getAttribute('aria-labelledby') ?? '').split(/\s+/)
      .map(id => document.getElementById(id)?.innerText ?? '').join(' ').trim();
    const inputLabel = [...(node.labels ?? [])].map(element => element.innerText).join(' ').trim();
    return (node.getAttribute('aria-label') || labelledBy || inputLabel || node.innerText || node.getAttribute('placeholder') || '')
      .replace(/\s+/g, ' ').trim().slice(0, 140);
  };
  const sensitive = /账号|用户名|密码|验证码|口令|令牌|密钥|password|user.?name|token|secret|otp|captcha/i;
  const authentication = /登录|登入|sign.?in|log.?in|授权|verify|验证/i;
  const candidates = [...document.querySelectorAll('a[href],button,[role=button],input,textarea')]
    .filter(node => node instanceof HTMLElement && visible(node) && !node.disabled);
  const controls = candidates.filter(node => {
    if (node instanceof HTMLAnchorElement) return new URL(node.href).origin === origin && !node.download;
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      return ['text', 'search', ''].includes(node.type === 'textarea' ? '' : node.type)
        && !sensitive.test([node.name, node.id, node.autocomplete, label(node)].join(' '));
    }
    return true;
  }).slice(0, 50);
  const refs = globalThis.__relayEdgeControls || { next: 0, current: new Map() };
  const ref = refs.current.get(control);
  const href = node => node instanceof HTMLAnchorElement ? node.href : undefined;
  const currentRef = ref && controls.includes(ref.node) && ref.label === label(ref.node) && ref.href === href(ref.node);
  const canFill = () => ref.node instanceof HTMLInputElement || ref.node instanceof HTMLTextAreaElement;
  if (action === 'describe') {
    return currentRef && !authentication.test(ref.label) && (value !== 'fill' || canFill()) ? ref.label : null;
  }
  if (action === 'click' || action === 'fill') {
    if (!currentRef || authentication.test(ref.label)) return;
    if (action === 'click') {
      if (ref.href) return { navigate: ref.href };
      ref.node.click();
    }
    else {
      const proto = ref.node instanceof HTMLInputElement ? HTMLInputElement.prototype
        : ref.node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : undefined;
      if (!proto || typeof value !== 'string' || value.length > 256) return;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(ref.node, value);
      ref.node.dispatchEvent(new Event('input', { bubbles: true }));
      ref.node.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  if (action === 'scroll') window.scrollBy(0, value === 'up' ? -600 : 600);
  refs.current.clear();
  globalThis.__relayEdgeControls = refs;
  const labels = controls.map(node => {
    const id = ++refs.next;
    const name = label(node);
    refs.current.set(id, { node, label: name, href: href(node) });
    return `[${id}] ${node.tagName} ${name}`;
  });
  const text = (document.body?.innerText ?? '').trim().slice(0, 6000);
  const has = selector => [...document.querySelectorAll(selector)].some(visible);
  const signInLabel = /^(?:重新登录|立即登录|登录|sign in|log in)$/i;
  const signIn = candidates.some(node => signInLabel.test(label(node)));
  const expired = /会话(?:已过期|失效|读取失败)|登录(?:已过期|失效)|请重新登录|session (?:has )?expired|sign in again/i.test(text);
  const loginForm = has('input[type="password"]') && (signIn || signInLabel.test(document.title.trim())
    || /(?:^|\/)(?:login|sign-in|signin)(?:\/|$)/i.test(location.pathname));
  const blocker = has('iframe[title*="captcha" i], input[autocomplete="one-time-code"]') ? 'security_check'
    : has('img[id*="qrcode" i], [class*="qrcode" i] img, [class*="qrcode" i] canvas') && /扫码登录|扫一扫|scan.*sign in/i.test(text) ? 'qr_login'
    : loginForm || signIn && expired ? 'sign_in' : null;
  return {
    title: document.title.slice(0, 180),
    text: blocker ? '页面需要人工登录或验证。' : [text, ...labels].join('\n').slice(0, 14000),
    blocker,
  };
}
