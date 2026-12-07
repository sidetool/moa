import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { Agent as HttpsAgent } from 'node:https';
import type { Agent } from 'node:http';
import { isIP } from 'node:net';
import { parseOutboundProxy, pinnedProxyAgent } from './proxy.js';
import { isPublicSourceAddress } from './vendor/source-http.mjs';

type Resolver = (host: string) => Promise<LookupAddress[]>;
const resolveHost: Resolver = host => lookup(host, { all: true, verbatim: true });

export async function publicAddresses(host: string, signal?: AbortSignal, resolve: Resolver = resolveHost) {
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  signal?.throwIfAborted();
  if (!addresses.length || addresses.some(a => !isPublicSourceAddress(a.address))) throw new Error('source_address_denied');
  return addresses;
}

interface Entry {
  key: string;
  agent: Agent;
  lifetime: AbortController;
  idle?: NodeJS.Timeout;
}

const dnsTtl = 5_000, idleTimeout = 10_000;
const sessionLimit = 8, processLimit = 64;
let pooledSockets = 0;

/** A playback session owns its agents. Each has at most one socket and one borrower. */
export class StreamPool {
  private entries = new Set<Entry>();
  private dns = new Map<string, { expires: number; addresses: LookupAddress[] }>();
  private closed = false;
  constructor(private resolve: Resolver = resolveHost, private now = () => performance.now()) {}

  async addresses(host: string, signal?: AbortSignal) {
    if (this.closed) throw new Error('source_connection_failed');
    const cached = this.dns.get(host);
    if (cached && cached.expires > this.now()) return cached.addresses;
    this.dns.delete(host);
    const addresses = await publicAddresses(host, signal, this.resolve);
    if (!this.closed && !isIP(host)) {
      if (this.dns.size >= 32) this.dns.delete(this.dns.keys().next().value!);
      this.dns.set(host, { expires: this.now() + dnsTtl, addresses });
    }
    return addresses;
  }

  acquire(url: URL, ip: string, proxy?: string) {
    if (this.closed) throw new Error('source_connection_failed');
    if (!isPublicSourceAddress(ip)) throw new Error('source_address_denied');
    const normalized = parseOutboundProxy(proxy);
    const key = JSON.stringify([normalized, url.origin, ip]);
    let entry: Entry | undefined;
    let oldestIdle: Entry | undefined;
    for (const slot of this.entries) {
      if (!slot.idle) continue;
      oldestIdle ??= slot;
      if (slot.key === key) { entry = slot; break; }
    }
    if (entry) {
      clearTimeout(entry.idle);
      entry.idle = undefined;
    } else {
      if (this.entries.size >= sessionLimit || pooledSockets >= processLimit) {
        if (!oldestIdle) return; // Overflow uses the existing single-request transport.
        this.drop(oldestIdle);
      }
      const lifetime = new AbortController();
      const agent = pinnedProxyAgent(normalized, url, ip, lifetime.signal, true)
        ?? new HttpsAgent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1, maxCachedSessions: 0 });
      entry = { key, agent, lifetime };
      this.entries.add(entry);
      pooledSockets++;
    }
    const slot = entry;
    let released = false;
    return { agent: slot.agent, release: (reusable: boolean) => {
      if (released || !this.entries.has(slot)) return;
      released = true;
      if (!reusable) { this.drop(slot); return; }
      // Release order also supplies the eviction order.
      this.entries.delete(slot);
      this.entries.add(slot);
      slot.idle = setTimeout(() => this.drop(slot), idleTimeout);
      slot.idle.unref();
    } };
  }

  private drop(entry: Entry) {
    if (!this.entries.delete(entry)) return;
    pooledSockets--;
    clearTimeout(entry.idle);
    entry.lifetime.abort();
    entry.agent.destroy();
  }

  close() {
    this.closed = true;
    for (const entry of this.entries) this.drop(entry);
    this.dns.clear();
  }
}
