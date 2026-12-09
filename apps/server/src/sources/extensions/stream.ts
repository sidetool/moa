import { pinnedProxyAgent } from './proxy.js';
import { request } from 'node:https';
import type { LookupAddress } from 'node:dns';
import { publicAddresses, type StreamPool } from './stream-pool.js';
import type { IncomingMessage } from 'node:http';

async function openStream(url: URL, addr: LookupAddress, headers: Record<string, string>, signal: AbortSignal, proxy?: string, pool?: StreamPool): Promise<IncomingMessage> {
  const loan = pool?.acquire(url, addr.address, proxy);
  const discard = () => loan?.release(false);
  if (loan) signal.addEventListener('abort', discard, { once: true });
  let reused = false;
  try {
    return await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(url, { signal, headers,
        agent: loan?.agent ?? pinnedProxyAgent(proxy, url, addr.address, signal) ?? false,
        lookup: (_host, options, cb) => queueMicrotask(() => options.all ? cb(null, [addr]) : cb(null, addr.address, addr.family)),
      }, response => {
        if (loan) {
          const release = () => {
            signal.removeEventListener('abort', discard);
            loan.release(response.readableEnded && response.complete && !signal.aborted);
          };
          response.once('end', release);
          response.once('close', release);
        }
        resolve(response);
      });
      req.setTimeout(30_000, () => req.destroy(new Error('source_stream_timeout')));
      req.on('error', err => { reused = req.reusedSocket; reject(err); });
      req.end();
    });
  } catch (err) {
    signal.removeEventListener('abort', discard);
    discard();
    // A peer can retire an idle connection just before the next GET gets headers.
    if (loan && reused && !signal.aborted && (err as NodeJS.ErrnoException).code === 'ECONNRESET')
      return openStream(url, addr, headers, signal, proxy);
    throw err;
  }
}

type StreamPurpose = 'playback' | 'preview';

export function crossOriginHeaders(input: Record<string, string>, purpose: StreamPurpose) {
  if (purpose === 'playback') {
    return Object.fromEntries(Object.entries(input).filter(([name]) => !/^(cookie|authorization)$/i.test(name)));
  }
  // Automatically fetched preview renditions only need representation and range hints.
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    if (['accept', 'accept-language', 'user-agent', 'range'].includes(key)) headers[name] = value;
    if (key === 'origin' || key === 'referer') {
      try {
        const url = new URL(value);
        if (url.protocol === 'https:' || url.protocol === 'http:')
          headers[name] = url.origin + (key === 'referer' ? '/' : '');
      } catch { /* An invalid referrer has no origin to forward. */ }
    }
  }
  return headers;
}

/** Stream large media without buffering it. Every redirect uses validated addresses for its own host. */
export async function publicStream(address: string, input: Record<string, string>, signal: AbortSignal, proxy?: string, pool?: StreamPool, purpose: StreamPurpose = 'playback'): Promise<{ response: IncomingMessage; url: string; credentialsStripped?: boolean }> {
  let url = new URL(address);
  let credentialsStripped = false;
  let headers: Record<string, string> = { 'user-agent': 'Mozilla/5.0', 'accept-encoding': 'identity' };
  for (const [k, v] of Object.entries(input).slice(0, 32)) {
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(k) || typeof v !== 'string' || v.length > 8192 || /[\r\n]/.test(v) || /^(host|connection|content-length|transfer-encoding|proxy-.*|accept-encoding)$/i.test(k)) continue;
    const name = k.toLowerCase();
    headers[name] = name === 'referer' ? new URL(v).href : name === 'origin' && v !== 'null' ? new URL(v).origin : v;
  }
  for (let redirects = 0; redirects <= 5; redirects++) {
    signal.throwIfAborted();
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 16_384) throw new Error('source_url_denied');
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = await (pool ? pool.addresses(hostname, signal) : publicAddresses(hostname, signal));
    signal.throwIfAborted();
    let response: IncomingMessage | undefined;
    for (let i = 0; i < addresses.length; i++) {
      const addr = addresses[i];
      try {
        response = await openStream(url, addr, headers, signal, proxy, pool); break;
      } catch (err) { if (signal.aborted || i === addresses.length - 1) throw err; }
    }
    if (!response) throw new Error('source_connection_failed');
    if ([301,302,303,307,308].includes(response.statusCode || 0)) {
      const location = response.headers.location; response.destroy();
      if (!location || redirects === 5) throw new Error('source_redirect_limit');
      const next = new URL(location, url);
      if (next.origin !== url.origin) { credentialsStripped = true; headers = { ...crossOriginHeaders(headers, purpose), 'accept-encoding': 'identity' }; }
      url = next; continue;
    }
    return { response, url: url.href, ...(credentialsStripped && {credentialsStripped}) };
  }
  throw new Error('source_redirect_limit');
}
