import { getConnInfo } from '@hono/node-server/conninfo';
import { isLoopbackIp, normalizeClientIp, resolveBackendClientIp } from '../../scripts/lib/client-ip.mjs';
import { isLocalOrPrivateHost } from '../../scripts/lib/relay-config.mjs';

type HttpContext = Parameters<typeof getConnInfo>[0];
export function getHttpPeerAddress(c: HttpContext): string | undefined {
  try { return getConnInfo(c).remote.address; } catch { return undefined; }
}

/** Called behind the backend access-token boundary; never trust raw client-supplied XFF. */
export function getHttpClientIp(c: HttpContext, remoteAddress = getHttpPeerAddress(c)): string {
  return resolveBackendClientIp(remoteAddress, c.req.header('x-relay-client-address'));
}

/** Only the Relay gateway on this machine can attest to a loopback browser connection. */
export function isHostBrowserRequest(c: HttpContext): boolean {
  if (!isLoopbackIp(getHttpPeerAddress(c)) || !isLoopbackIp(c.req.header('x-relay-client-address'))) return false;
  if (c.req.header('x-forwarded-host') || c.req.header('x-forwarded-proto')) return false;
  const host = new URL(c.req.url).hostname;
  return host === 'localhost' || isLoopbackIp(host.replace(/^\[|\]$/g, ''));
}

/** Require both a local destination and a known local client behind the Relay gateway. */
export function isLocalFilePreviewRequest(c: HttpContext): boolean {
  const peer = normalizeClientIp(getHttpPeerAddress(c));
  if (!peer) return false;
  const host = new URL(c.req.url).hostname;
  const hostIp = normalizeClientIp(host.replace(/^\[|\]$/g, ''));
  if (host !== 'localhost' && !isLocalPreviewIp(hostIp)) return false;

  const clientIp = isLoopbackIp(peer) ? normalizeClientIp(c.req.header('x-relay-client-address')) : peer;
  return isLocalPreviewIp(clientIp);
}

function isLocalPreviewIp(ip: string | undefined): boolean {
  return ip !== undefined && (isLoopbackIp(ip) || isLocalOrPrivateHost(ip.includes(':') ? `[${ip}]` : ip));
}
