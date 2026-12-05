import type { BrowserSiteAdapter } from '../../browser/sites.js';

export const wechatOfficialAccountSite = {
  origin: 'https://mp.weixin.qq.com',
  aliases: ['微信公众平台', '微信公众号后台'],
  loginQrSelector: 'img.login__type__container__scan__qrcode',
  profile: {
    directory: 'wechat-desktop-profile',
    landingPath: '/',
    authenticatedPathPrefix: '/cgi-bin/',
    allowsNavigation: url => url.protocol === 'https:' && url.hostname.endsWith('.weixin.qq.com'),
  },
  handoffActions: {
    qr_login: '用手机微信「扫一扫」扫描页面上的登录二维码，按手机提示确认，等 Edge 进入公众号后台。',
  },
} satisfies BrowserSiteAdapter;
