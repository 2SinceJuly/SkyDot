import https from 'node:https';
import net from 'node:net';
import type { IncomingHttpHeaders } from 'node:http';
import { MAX_FEED_BYTES, parseFeed, type FeedSnapshot } from './feed-parser.js';
import { resolvePublicAddresses, validateSafeHttpsUrl } from './url-safety.js';

export type FeedValidators = {
  finalUrl?: string;
  etag?: string;
  modified?: string;
};
export type FeedFetchResult = FeedValidators & {
  finalUrl: string;
  snapshot: FeedSnapshot | null;
};
type Reply = { status: number; headers: IncomingHttpHeaders; bytes: Buffer };
export type FeedTransport = (
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal,
) => Promise<Reply>;

function sourceUrl(value: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new Error('请输入有效的公开 HTTPS 订阅源地址。');
  }
  if (url.username || url.password || validateSafeHttpsUrl(url.href))
    throw new Error('订阅源只接受无账号凭据的公开 HTTPS 地址。');
  url.hash = '';
  return url;
}
export function canonicalFeedUrl(value: string) {
  return sourceUrl(value).href;
}

// Refuse non-unicast IP ranges in addition to the shared local and private address checks.
const special = new net.BlockList();
for (const [address, prefix] of [
  ['100.64.0.0', 10],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const)
  special.addSubnet(address, prefix, 'ipv4');
const global6 = new net.BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [
  ['2001:db8::', 32],
  ['2001::', 32],
  ['2002::', 16],
] as const)
  special.addSubnet(address, prefix, 'ipv6');

const publicTransport: FeedTransport = async (url, headers, signal) => {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  signal.throwIfAborted();
  const addresses = await new Promise<
    Awaited<ReturnType<typeof resolvePublicAddresses>>
  >((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    resolvePublicAddresses(hostname, '订阅源')
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
  signal.throwIfAborted();
  if (
    addresses.some((ip) =>
      ip.family === 4
        ? special.check(ip.address, 'ipv4')
        : !global6.check(ip.address, 'ipv6') ||
          special.check(ip.address, 'ipv6'),
    )
  ) {
    throw new Error('订阅源没有可访问的公网地址。');
  }
  // Connect directly to an inspected address; send the original hostname for HTTP and TLS verification.
  const address = addresses.find((ip) => ip.family === 4) ?? addresses[0]!;
  return new Promise<Reply>((resolve, reject) => {
    const req = https.get(
      {
        hostname: address.address,
        family: address.family,
        port: url.port || 443,
        path: url.pathname + url.search,
        ...(net.isIP(hostname) ? {} : { servername: hostname }),
        agent: false,
        signal,
        headers: { ...headers, host: url.host },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          res.destroy();
          resolve({ status, headers: res.headers, bytes: Buffer.alloc(0) });
          return;
        }
        if (Number(res.headers['content-length']) > MAX_FEED_BYTES) {
          res.destroy();
          reject(new Error('订阅源超过 1 MiB。'));
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX_FEED_BYTES) {
            res.destroy(new Error('订阅源超过 1 MiB。'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status,
            headers: res.headers,
            bytes: Buffer.concat(chunks, length),
          }),
        );
      },
    );
    req.on('error', reject);
  });
};

const safeHeader = (v: string | string[] | undefined) =>
  typeof v === 'string' && v.length <= 500 && !/[\r\n]/.test(v) ? v : undefined;

export async function fetchFeed(
  input: string,
  validators: FeedValidators = {},
  outer?: AbortSignal,
  transport: FeedTransport = publicTransport,
): Promise<FeedFetchResult> {
  const timeout = AbortSignal.timeout(15000);
  const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  let url = sourceUrl(input);
  const visited = new Set<string>();
  for (let i = 0; i <= 4; i++) {
    if (visited.has(url.href)) throw new Error('订阅源重定向循环。');
    visited.add(url.href);
    const headers: Record<string, string> = {
      accept:
        'application/atom+xml, application/rss+xml, application/xml, text/xml;q=0.9',
      'accept-encoding': 'identity',
      'user-agent': 'SkyDot/1.0 (feed reader)',
    };
    const conditional = url.href === validators.finalUrl;
    if (conditional && safeHeader(validators.etag))
      headers['if-none-match'] = validators.etag!;
    if (conditional && safeHeader(validators.modified))
      headers['if-modified-since'] = validators.modified!;
    const reply = await transport(url, headers, signal);
    signal.throwIfAborted();
    if (
      [301, 302, 303, 307, 308].includes(reply.status) &&
      reply.headers.location
    ) {
      url = sourceUrl(reply.headers.location, url);
      continue;
    }
    const state = {
      finalUrl: url.href,
      etag: safeHeader(reply.headers.etag),
      modified: safeHeader(reply.headers['last-modified']),
    };
    if (
      reply.status === 304 &&
      conditional &&
      (headers['if-none-match'] || headers['if-modified-since'])
    )
      return {
        ...validators,
        ...state,
        etag: state.etag ?? validators.etag,
        modified: state.modified ?? validators.modified,
        snapshot: null,
      };
    if (reply.status !== 200)
      throw new Error('订阅源返回 HTTP ' + reply.status + '。');
    if (reply.bytes.length > MAX_FEED_BYTES)
      throw new Error('订阅源超过 1 MiB。');
    const prefix = reply.bytes.subarray(0, 180).toString('ascii');
    const encoding =
      reply.bytes[0] === 0xff && reply.bytes[1] === 0xfe
        ? 'utf-16le'
        : reply.bytes[0] === 0xfe && reply.bytes[1] === 0xff
          ? 'utf-16be'
          : (prefix.match(
              /^\s*<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i,
            )?.[1] ?? 'utf-8');
    let xml: string;
    try {
      xml = new TextDecoder(encoding, { fatal: true }).decode(reply.bytes);
    } catch {
      throw new Error('订阅源的文字编码无法读取。');
    }
    return { ...state, snapshot: parseFeed(xml, url.href) };
  }
  throw new Error('订阅源重定向次数过多。');
}
