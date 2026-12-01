import { closeShortNative, prepareShortNative, warmShortNative, type ShortsNativeSession } from "../../api/shorts";
import { currentProfileId } from "../../lib/api";
import { homePrewarm } from "./home-prewarm";

const KEEP_MS = 120_000; // a prepared but unused answer is trusted this long (the server lease is longer)
const AHEAD = 2;
const UNCLAIMED_MS = 5_000;

/** One preparation request; whoever holds it releases its lease. */
export interface NativeTicket { key: string; profile?: string; promise: Promise<ShortsNativeSession>; abort: AbortController; session?: ShortsNativeSession; settledAt?: number; dropped?: boolean; returned?: number; shouldWarm?: boolean; warming?: boolean; speculative?: boolean }

/** Per-feed preparation of the next two works; the playing work's ticket belongs to its player. The first
 *  ahead is requested at once, the second only after the first settles, so the foreground keeps capacity.
 *  Prefetched leases ask the server to warm their first media; nothing here plays media or reports
 *  seen/skip. A failed prefetch is kept, so moving there shows that failure instead of repeating it. */
export class NativePool {
  private slots = new Map<string, NativeTicket>();
  private wanted: string[] = [];
  private disposed = false;

  private warm(ticket: NativeTicket) {
    ticket.shouldWarm = true;
    if (!ticket.session || ticket.dropped || ticket.warming) return;
    ticket.warming = true;
    warmShortNative(ticket.session.sessionId, ticket.abort.signal).catch(() => {});
  }

  private request(key: string, mode: "first" | "current" | "next" | "warm"): NativeTicket {
    const speculative = mode === "next" || mode === "warm";
    const abort = new AbortController();
    const ticket: NativeTicket = { key, profile: currentProfileId() ?? undefined, abort, speculative, shouldWarm: mode === "warm", promise: undefined as unknown as Promise<ShortsNativeSession> };
    const prepare = () => prepareShortNative(key, abort.signal, speculative);
    const result = mode === "first" ? homePrewarm.take(key, abort.signal).then(session => {
      if (session) return session; // a dropped ticket still releases a late successful claim
      abort.signal.throwIfAborted();
      return prepare();
    }) : prepare();
    ticket.promise = result.then(session => {
      ticket.session = session; ticket.settledAt = Date.now();
      if (ticket.dropped) closeShortNative(session.sessionId, ticket.profile); // released while still preparing
      else if (ticket.shouldWarm) this.warm(ticket);
      return session;
    }, error => { ticket.settledAt = Date.now(); throw error; });
    ticket.promise.catch(() => {}); // a failure is read by whoever takes the ticket
    return ticket;
  }
  private static drop(ticket: NativeTicket) {
    if (ticket.dropped) return;
    ticket.dropped = true;
    window.clearTimeout(ticket.returned);
    ticket.abort.abort();
    if (ticket.session) closeShortNative(ticket.session.sessionId, ticket.profile);
  }
  private static fresh(ticket: NativeTicket) { return ticket.settledAt === undefined || Date.now() - ticket.settledAt < KEEP_MS; }
  /** Keep only `keys`; everything else is released. */
  private keep(keys: string[]) {
    for (const [key, ticket] of this.slots) if (!keys.includes(key) || !NativePool.fresh(ticket)) { NativePool.drop(ticket); this.slots.delete(key); }
  }

  /** The feed knows its first key before its stage is mounted. Only the player can keep its ticket. */
  prime(key: string, ahead: string[]) {
    if (this.disposed || this.slots.has(key)) return;
    const ticket = this.request(key, "first");
    this.slots.set(key, ticket);
    ticket.returned = window.setTimeout(() => {
      if (this.slots.get(key) === ticket) this.release();
    }, UNCLAIMED_MS);
    ticket.promise.then(() => {
      if (this.slots.get(key) === ticket) this.prepareNext(ahead);
    }, () => {});
  }

  /** Start one extraction while current media loads. Warm bytes and the second ticket wait for playing. */
  prepareNext(ahead: string[]) {
    const first = ahead[0];
    if (this.disposed || !first || this.slots.has(first)) return;
    this.slots.set(first, this.request(first, "next"));
  }
  /** Prepare the works after the playing one, in order. Repeated calls with the same keys do nothing. */
  prefetch(keys: string[]) {
    if (this.disposed) return;
    const next = keys.slice(0, AHEAD);
    this.wanted = next;
    this.keep(next);
    const [first, second] = next;
    if (!first) return;
    if (!this.slots.has(first)) this.slots.set(first, this.request(first, "warm"));
    this.warm(this.slots.get(first)!);
    if (!second || this.slots.has(second)) return;
    const gate = this.slots.get(first)!;
    const later = () => {
      if (this.disposed || gate.dropped || !this.wanted.includes(second) || this.slots.has(second)) return;
      this.slots.set(second, this.request(second, "warm"));
    };
    gate.promise.then(later, later);
  }
  /** The standby decoder borrows this slot until its slide is settled. */
  peek(key: string) {
    const ticket = this.slots.get(key);
    if (ticket && !ticket.dropped && NativePool.fresh(ticket)) return ticket;
  }
  claim(ticket: NativeTicket, ahead: string[]) {
    if (this.peek(ticket.key) !== ticket || !ticket.session) return false;
    this.slots.delete(ticket.key);
    ticket.speculative = false;
    this.keep(ahead.slice(0, AHEAD));
    window.clearTimeout(ticket.returned);
    return true;
  }
  discard(ticket: NativeTicket) {
    if (this.slots.get(ticket.key) !== ticket) return;
    this.slots.delete(ticket.key);
    NativePool.drop(ticket);
  }
  remaining(ticket: NativeTicket) {
    return Math.max(0, KEEP_MS - (Date.now() - (ticket.settledAt ?? Date.now())));
  }
  /** The player's ticket: the prepared one when it matches and is fresh, otherwise a new request. Works
   *  that are no longer ahead (a jump back or forward) are released first to free their leases. */
  take(key: string, ahead: string[]): NativeTicket {
    const slot = this.slots.get(key);
    this.slots.delete(key);
    this.keep(ahead.slice(0, AHEAD));
    if (slot) window.clearTimeout(slot.returned);
    if (slot && NativePool.fresh(slot) && !slot.dropped) {
      if (slot.speculative) {
        slot.speculative = false;
        slot.promise = slot.promise.catch(error => {
          if (error?.code !== "shorts-native-deferred" || slot.abort.signal.aborted) throw error;
          return prepareShortNative(key, slot.abort.signal).then(session => {
            slot.session = session;
            if (slot.dropped) closeShortNative(session.sessionId, slot.profile);
            return session;
          });
        });
      }
      return slot;
    }
    if (slot) NativePool.drop(slot);
    return this.request(key, "current");
  }
  /** Hand back a ticket the player never used. Unless taken again right away, it is released. */
  giveBack(ticket: NativeTicket) {
    if (this.disposed || ticket.dropped || this.slots.has(ticket.key) || this.slots.size >= AHEAD) return NativePool.drop(ticket);
    this.slots.set(ticket.key, ticket);
    ticket.returned = window.setTimeout(() => { if (this.slots.get(ticket.key) === ticket && !this.wanted.includes(ticket.key)) { this.slots.delete(ticket.key); NativePool.drop(ticket); } }, 0);
  }
  static close(ticket: NativeTicket) { NativePool.drop(ticket); }
  release() { for (const ticket of this.slots.values()) NativePool.drop(ticket); this.slots.clear(); this.wanted = []; }
  dispose() { this.disposed = true; this.release(); }
  /** Undo `dispose` when the owner mounts again (React's development double mount). */
  open() { this.disposed = false; }
}
