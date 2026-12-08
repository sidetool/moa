import { createHash } from 'node:crypto';
import type { compatibilityHttp, CompatibilityHttpInput } from './extensions/http.js';
import { compatibilityHttpPolicy } from './extensions/http-options.js';

type Response = Awaited<ReturnType<typeof compatibilityHttp>>;
export interface DocumentViewer { account: string; profile: string }
export interface DocumentContext extends DocumentViewer {
  version: string;
  seed: boolean;
}
const defaultLimits = { ttl: 30_000, body: 512 * 1024, bytes: 8 * 1024 * 1024, entries: 128 };
const representationHeaders = new Set(['accept', 'accept-encoding', 'accept-language', 'user-agent', 'origin', 'referer']);
const documentTypes = new Set(['text/html', 'application/xhtml+xml', 'application/json', 'text/xml', 'application/xml']);

function requestKey(source: string, proxy: string | undefined, context: DocumentContext, input: CompatibilityHttpInput) {
  if (!context.account || !context.profile || !context.version || (input.method ?? 'GET') !== 'GET' ||
      input.body !== undefined || input.options?.browserSession || typeof input.url !== 'string' || input.url.length > 8192) return;
  const url = URL.parse(input.url);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return;
  for (const name of url.searchParams.keys()) {
    if (/^(?:access_token|token|api[_-]?key|auth(?:orization)?|sig(?:nature)?|x-(?:amz|goog)-.+)$/i.test(name)) return;
  }
  const headers = new Map<string, string>();
  if (input.headers !== undefined && (!input.headers || typeof input.headers !== 'object' || Array.isArray(input.headers))) return;
  for (const [raw, value] of Object.entries(input.headers ?? {})) {
    const name = raw.toLowerCase();
    // Unknown headers may carry a source-specific credential. Conditionals and ranges also need the origin.
    if (!representationHeaders.has(name) || headers.has(name) || typeof value !== 'string' || value.length > 8192) return;
    headers.set(name, value);
  }
  const policy = compatibilityHttpPolicy(input.options);
  return createHash('sha256').update(JSON.stringify([source, proxy, context.version, context.account, context.profile,
    input.url, [...headers].sort(([a], [b]) => a.localeCompare(b)), policy])).digest('hex');
}

function freshness(response: Response, started: number, now: number, ttl: number) {
  const h = response.headers;
  if (response.statusCode !== 200 || response.redirected || h['set-cookie'] !== undefined || h['set-cookie2'] !== undefined ||
      h['content-range'] !== undefined || h['www-authenticate'] !== undefined || h['cf-mitigated'] === 'challenge' || h.pragma !== undefined || !documentTypes.has(response.contentType.split(';')[0].trim().toLowerCase())) return 0;
  if (h.vary && h.vary.toLowerCase().split(',').some(name => !representationHeaders.has(name.trim()) && name.trim() !== 'host')) return 0;
  if ((h['cache-control'] ?? '').includes('"')) return 0;
  const directives = (h['cache-control'] ?? '').toLowerCase().split(',').map(d => d.trim());
  if (directives.some(d => /^(?:no-store|no-cache|private)\b/.test(d))) return 0;
  const age = h.age ?? '0';
  if (!/^\d+$/.test(age)) return 0;
  const date = h.date === undefined ? started : Date.parse(h.date);
  if (!Number.isFinite(date)) return 0;
  const ages: number[] = [];
  for (const name of ['max-age', 's-maxage']) {
    const values = directives.filter(d => d.split('=', 1)[0].trim() === name);
    if (!values.length) continue;
    const match = /^(?:max-age|s-maxage)\s*=\s*(\d+)$/.exec(values[0]);
    if (values.length !== 1 || !match) return 0;
    ages.push(Number(match[1]) * 1000);
  }
  let lifetime = ttl;
  if (ages.length) {
    lifetime = Math.min(...ages);
  } else if (h.expires !== undefined) {
    lifetime = Date.parse(h.expires) - date;
    if (!Number.isFinite(lifetime)) return 0;
  } else if (!directives.includes('public')) return 0;
  const currentAge = Math.max(now - date, Number(age) * 1000 + Math.max(0, now - started));
  return Math.min(ttl, lifetime - currentAge);
}

function copy(response: Response): Response {
  return { ...response, bytes: Buffer.from(response.bytes), headers: structuredClone(response.headers) };
}

interface Entry { producer: Flight; response: Response; expires: number; size: number; timer: NodeJS.Timeout }
interface Flight { source: string; done: Promise<void>; release: () => void }

/** Only a detail read can publish a document. Video-only requests always reach the origin on a miss. */
export class SourceDocuments {
  private entries = new Map<string, Entry>();
  private flights = new Map<string, Flight>();
  private bytes = 0;
  constructor(private limits = defaultLimits) {}

  private drop(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(key);
    this.bytes -= entry.size;
  }
  clear(source?: string) {
    for (const [key, entry] of this.entries) if (!source || entry.producer.source === source) this.drop(key);
    // Owners still receive their own response, but cannot republish in the next generation.
    for (const [key, flight] of this.flights) if (!source || flight.source === source) {
      this.flights.delete(key);
      flight.release();
    }
  }
  private get(key: string, producer?: Flight) {
    const entry = this.entries.get(key);
    if (entry && Date.now() < entry.expires) return !producer || entry.producer === producer ? copy(entry.response) : undefined;
    this.drop(key);
  }
  private put(producer: Flight, key: string, response: Response, started: number) {
    if (response.bytes.length > this.limits.body) return;
    const now = Date.now();
    const ttl = freshness(response, started, now, this.limits.ttl);
    if (!(ttl > 0)) return;
    const size = response.bytes.byteLength + Buffer.byteLength(JSON.stringify(response.headers)) +
      Buffer.byteLength(response.url ?? '') + Buffer.byteLength(response.contentType) + key.length + producer.source.length;
    if (size > this.limits.bytes) return;
    while (this.entries.size && (this.entries.size >= this.limits.entries || this.bytes + size > this.limits.bytes)) {
      this.drop(this.entries.keys().next().value!);
    }
    this.entries.set(key, { producer, response: copy(response), expires: now + ttl, size, timer: setTimeout(() => this.drop(key), ttl).unref() });
    this.bytes += size;
  }
  async request(source: string, proxy: string | undefined, context: DocumentContext, input: CompatibilityHttpInput,
                signal: AbortSignal, load: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
    signal.throwIfAborted();
    const key = requestKey(source, proxy, context, input);
    if (!key) return load(signal);
    const hit = this.get(key);
    if (hit) return hit;
    const flight = this.flights.get(key);
    if (flight) {
      // A follower may only read a published result; a private response or failure needs its own request.
      const timeout = AbortSignal.timeout(compatibilityHttpPolicy(input.options).timeoutMs);
      const deadline = AbortSignal.any([signal, timeout]);
      try {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(deadline.reason);
          deadline.addEventListener('abort', abort, { once: true });
          flight.done.then(() => { deadline.removeEventListener('abort', abort); resolve(); });
          if (deadline.aborted) abort();
        });
        deadline.throwIfAborted();
        return this.get(key, flight) ?? await load(deadline);
      } catch (error) {
        if (timeout.aborted && !signal.aborted) throw new Error('source_request_timeout');
        throw error;
      }
    }
    if (!context.seed || this.flights.size >= this.limits.entries) return load(signal);
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    const owner = { source, done, release };
    this.flights.set(key, owner);
    const started = Date.now();
    try {
      const response = await load(signal);
      if (!signal.aborted && this.flights.get(key) === owner) this.put(owner, key, response, started);
      return response;
    } finally {
      if (this.flights.get(key) === owner) this.flights.delete(key);
      release();
    }
  }
}
