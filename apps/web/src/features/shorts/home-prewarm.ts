import type { ShortsFeed } from "@moa/shared";
import { closeShortNative, warmShortNative, type ShortsNativeSession } from "../../api/shorts";
import { api, currentProfileId } from "../../lib/api";

export type PrewarmDevice = Pick<Navigator, "hardwareConcurrency"> & { deviceMemory?: number; connection?: EventTarget & { saveData?: boolean; effectiveType?: string } };
export function allowsHomePrewarm(device: PrewarmDevice) {
  return !device.connection?.saveData && !["slow-2g", "2g"].includes(device.connection?.effectiveType ?? "") &&
    !(device.deviceMemory && device.deviceMemory <= 2) && !(device.hardwareConcurrency && device.hardwareConcurrency <= 2);
}

type Reservation = {
  scope: string; profile: string; abort: AbortController; key?: string;
  ready?: Promise<(ShortsNativeSession & { keepForMs: number }) | null>;
  session?: ShortsNativeSession; timer?: number;
};

/** The only owner before the first Shorts player takes over. No media URL or feed page is persisted. */
export class HomePrewarm {
  private held?: Reservation;

  private drop(entry: Reservation) {
    if (this.held === entry) this.held = undefined;
    window.clearTimeout(entry.timer);
    if (entry.abort.signal.aborted) return;
    entry.abort.abort();
    if (entry.session) closeShortNative(entry.session.sessionId, entry.profile);
  }
  clear() { if (this.held) this.drop(this.held); }
  keep(scope: string | null) { if (this.held?.scope !== scope) this.clear(); }

  start(profile: string, scope: string) {
    if (this.held?.scope === scope) return;
    this.clear();
    const entry: Reservation = { profile, scope, abort: new AbortController() };
    this.held = entry;
    const signal = entry.abort.signal;
    entry.timer = window.setTimeout(() => this.drop(entry), 120_000);
    entry.ready = (async () => {
      const feed = await api<ShortsFeed>("/shorts", { signal });
      const key = feed.status === "ready" && feed.items[0]?.key;
      if (!key || signal.aborted || currentProfileId() !== profile) return null;
      entry.key = key;
      const session = await api<ShortsNativeSession & { keepForMs: number }>(`/shorts/${encodeURIComponent(key)}/native`, { method: "POST", body: { home: true }, signal });
      if (signal.aborted || currentProfileId() !== profile || !(session.keepForMs > 0)) {
        closeShortNative(session.sessionId, profile);
        return null;
      }
      entry.session = session;
      window.clearTimeout(entry.timer);
      entry.timer = window.setTimeout(() => this.drop(entry), Math.min(120_000, session.keepForMs));
      warmShortNative(session.sessionId, signal).catch(() => {});
      return session;
    })().catch(() => null).then(session => {
      if (!session) this.drop(entry);
      return session;
    });
  }

  async take(key: string, signal: AbortSignal): Promise<ShortsNativeSession | null> {
    const entry = this.held;
    if (!entry) return null;
    if (entry.key !== key || entry.profile !== currentProfileId()) { this.clear(); return null; }
    this.held = undefined;
    const cancel = () => this.drop(entry);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      const session = await entry.ready;
      signal.throwIfAborted();
      if (!session || entry.abort.signal.aborted) return null;
      await api(`/shorts/native/${encodeURIComponent(session.sessionId)}/claim`, {
        method: "POST", body: { key }, signal: entry.abort.signal
      });
      signal.throwIfAborted();
      if (entry.abort.signal.aborted) return null;
      window.clearTimeout(entry.timer);
      entry.session = undefined; // player now releases the original warmed lease
      return session;
    } catch (error) {
      const expired = entry.abort.signal.aborted;
      this.drop(entry);
      signal.throwIfAborted();
      if (expired || (error as { status?: number }).status === 410) return null;
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (!entry.session) window.clearTimeout(entry.timer);
    }
  }
}
export const homePrewarm = new HomePrewarm();
