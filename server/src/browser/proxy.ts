import { lookup } from 'node:dns/promises';
import { createServer } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import { isPublicIp } from '../news/sources/safe-fetch.js';
import { browserSiteTargetFromMessage } from './sites.js';

export function parseBrowserTarget(input: string): URL | null {
  if (input.length > 2048) return null;
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hostname.endsWith('.')) return null;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(hostname) ? !isPublicIp(hostname) : !hostname.includes('.') || /\.(localhost|local|internal|lan|home|test|invalid)$/.test(hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

export function browserTargetsFromUserMessage(content: string): string[] {
  const targets = new Set<string>();
  for (const match of content.matchAll(/https:\/\/[^\s<>"'`，。；！？]+/gi)) {
    const url = parseBrowserTarget(match[0].replace(/[)\]}.,;!?]+$/, ''));
    if (url) targets.add(url.href);
    if (targets.size >= 12) break;
  }
  const knownTarget = targets.size ? undefined : browserSiteTargetFromMessage(content);
  if (knownTarget) targets.add(knownTarget);
  return [...targets];
}

type PublicLookup = (host: string) => Promise<Array<{ address: string; family: number }>>;

export async function resolveBrowserConnect(authority: string, resolve: PublicLookup = host => lookup(host, { all: true })) {
  if (!authority.endsWith(':443') || /[/?#@%\s]/.test(authority)) return null;
  const url = parseBrowserTarget(`https://${authority}/`);
  if (!url) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  // Follow the same system TUN behavior as the HTTPS reader for domain lookups. Edge still validates the original TLS hostname.
  if (!addresses.length || addresses.some(entry => !isPublicIp(entry.address, family === 0)
    || /^2002:|^2001:(?:0{1,4})?:/i.test(entry.address))) return null;
  return addresses.find(entry => entry.family === 4) ?? addresses[0];
}

/** Edge only reaches public TLS destinations through the address we actually checked. */
export async function startBrowserProxy(allowedHost?: string) {
  const sockets = new Set<Socket>();
  const server = createServer((_request, response) => { response.writeHead(403).end(); });
  const track = (socket: Socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
    socket.setTimeout(60_000, () => socket.destroy());
  };
  server.on('connection', track);
  server.on('connect', (request, client, head) => {
    client.pause();
    const reject = () => { if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); };
    if (sockets.size > 80 || !request.url || (allowedHost && request.url.toLowerCase() !== allowedHost + ':443')) { reject(); return; }
    void resolveBrowserConnect(request.url).then(target => {
      if (!target || client.destroyed) { reject(); return; }
      const upstream = connect({ host: target.address, port: 443, family: target.family });
      track(upstream);
      client.once('close', () => upstream.destroy());
      upstream.once('error', reject);
      upstream.once('close', () => client.destroy());
      upstream.once('connect', () => {
        if (client.destroyed) { upstream.destroy(); return; }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
    }).catch(reject);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法获取浏览器代理地址');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
