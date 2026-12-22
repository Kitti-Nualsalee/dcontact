/**
 * #1331 the only way a flow reaches outside: BOT participants and the API node (ADR-042 §10).
 *
 * - https only; plain http and internal addresses (loopback, private, link-local, CGNAT, multicast) are
 *   refused unless the deployment allows them (`FLOW_CONNECTIONS_ALLOW_PRIVATE=on`, dev and Solo only).
 * - The address is checked after DNS resolution and the connection is made to the checked address, so a
 *   name that resolves to an internal address later (DNS rebinding) is refused as well.
 * - Redirects are not followed; the answer is read up to a size limit; one deadline covers it all.
 * - The request is signed with the connection's secret: `X-DContact-Signature: t=<unix seconds>,v1=<hex>`
 *   where v1 = HMAC-SHA256(secret, "<t>.<METHOD>.<path and query>.<body>").
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export type OutboundErrorCode =
  'INVALID_URL' | 'BLOCKED_ADDRESS' | 'TIMEOUT' | 'NETWORK' | 'TOO_LARGE';

export type OutboundResult =
  | { readonly kind: 'response'; readonly status: number; readonly body: string }
  | { readonly kind: 'error'; readonly code: OutboundErrorCode };

export interface OutboundRequest {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface OutboundOptions {
  readonly allowPrivate: boolean;
  /** largest answer read, in bytes */
  readonly maxBytes: number;
}

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  // unspecified, loopback and IPv4-compatible addresses
  ['::', 96],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001::', 32], // Teredo
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10], // site-local
  ['ff00::', 8],
] as const)
  blocked.addSubnet(network, prefix, 'ipv6');

/** Whether an address is internal; an IPv4 address written as IPv6 is checked as IPv4. */
export function isInternalAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return blocked.check(mapped[1]!, 'ipv4');
  const family = isIP(address);
  if (family === 4) return blocked.check(address, 'ipv4');
  if (family === 6) return blocked.check(address, 'ipv6');
  return true;
}

/**
 * `t=<ts>,v1=<hex HMAC-SHA256(secret, "<ts>.<METHOD>.<path and query>.<body>")>`: the method and the
 * path are signed too, so a signature cannot be replayed against another path of the same endpoint.
 */
export function signature(
  secret: string,
  timestamp: number,
  request: { method: string; url: string; body: string },
): string {
  const url = new URL(request.url);
  const signed = `${timestamp}.${request.method.toUpperCase()}.${url.pathname}${url.search}.${request.body}`;
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(signed).digest('hex')}`;
}

/** how old a signed callback may be, either way */
export const SIGNATURE_TOLERANCE_SEC = 300;

const SIGNATURE_HEADER = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;

/** Whether a signature header is well formed and recent: checked before any secret is looked up. */
export function signatureFresh(header: string | undefined, nowSec: number): boolean {
  const match = SIGNATURE_HEADER.exec(header ?? '');
  return !!match && Math.abs(nowSec - Number(match[1])) <= SIGNATURE_TOLERANCE_SEC;
}

/** Checks `t=<ts>,v1=<hex>` over `<ts>.<body>` in constant time and within the tolerance. */
export function verifySignature(
  secret: string,
  header: string | undefined,
  request: { method: string; url: string; body: string },
  nowSec: number,
): boolean {
  const match = SIGNATURE_HEADER.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (Math.abs(nowSec - timestamp) > SIGNATURE_TOLERANCE_SEC) return false;
  const expected = Buffer.from(signature(secret, timestamp, request).slice(-64), 'hex');
  return timingSafeEqual(expected, Buffer.from(match[2]!, 'hex'));
}

class BlockedAddress extends Error {
  readonly code = 'BLOCKED_ADDRESS';
}

/** DNS lookup that refuses the whole name when any of its addresses is internal. */
function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '', 0);
      const list = addresses as LookupAddress[];
      if (!list.length) return callback(new Error('no address'), '', 0);
      if (!allowPrivate && list.some((entry) => isInternalAddress(entry.address)))
        return callback(new BlockedAddress('internal address'), '', 0);
      if ((options as { all?: boolean }).all) return callback(null, list as never);
      callback(null, list[0]!.address, list[0]!.family);
    });
  };
}

export function sendOutbound(
  request: OutboundRequest,
  options: OutboundOptions,
): Promise<OutboundResult> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return Promise.resolve({ kind: 'error', code: 'INVALID_URL' });
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && options.allowPrivate))
    return Promise.resolve({ kind: 'error', code: 'INVALID_URL' });
  if (url.username || url.password) return Promise.resolve({ kind: 'error', code: 'INVALID_URL' });
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && !options.allowPrivate && isInternalAddress(literal))
    return Promise.resolve({ kind: 'error', code: 'BLOCKED_ADDRESS' });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: OutboundResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const body = request.body === undefined ? undefined : Buffer.from(request.body, 'utf8');
    const client = (secure ? https : http).request(
      url,
      {
        method: request.method,
        lookup: guardedLookup(options.allowPrivate),
        headers: {
          accept: 'application/json',
          'user-agent': 'D-Contact-Flow/1',
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
          ...request.headers,
        },
        // a pooled socket might have been opened to an address checked long ago
        agent: false,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            finish({ kind: 'error', code: 'TOO_LARGE' });
            client.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () =>
          finish({
            kind: 'response',
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        response.on('error', () => finish({ kind: 'error', code: 'NETWORK' }));
      },
    );
    const timer = setTimeout(() => {
      finish({ kind: 'error', code: 'TIMEOUT' });
      client.destroy();
    }, request.timeoutMs);
    client.on('error', (error: Error & { code?: string }) =>
      finish({
        kind: 'error',
        code:
          error instanceof BlockedAddress || error.code === 'BLOCKED_ADDRESS'
            ? 'BLOCKED_ADDRESS'
            : 'NETWORK',
      }),
    );
    if (body) client.write(body);
    client.end();
  });
}
