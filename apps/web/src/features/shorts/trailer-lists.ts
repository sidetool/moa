import { shortsTrailers } from "../../api/shorts";

type TrailerList = { trailers: string[]; checked: boolean };
type Entry = { promise: Promise<TrailerList>; abort: AbortController; at: number };

const KEEP_MS = 5 * 60_000; // candidate lists change rarely; a feed session rarely stays longer
const LIMIT = 4;

/** Per-feed trailer lists for the YouTube player: the next work's list is asked for while the current one
 *  plays, so a swipe there starts the player at once. Lists carry no media and no playback state; a
 *  failed or expired answer is dropped, so a retry always asks again. */
export class TrailerLists {
  private entries = new Map<string, Entry>();

  private fresh(entry: Entry) { return performance.now() - entry.at < KEEP_MS; }
  private start(key: string): Entry {
    const abort = new AbortController();
    const entry: Entry = { abort, at: performance.now(), promise: shortsTrailers(key, abort.signal) };
    entry.promise.catch(() => { if (this.entries.get(key) === entry) this.entries.delete(key); });
    this.entries.set(key, entry);
    for (const [old, item] of this.entries) {
      if (this.entries.size <= LIMIT) break;
      if (old !== key) { item.abort.abort(); this.entries.delete(old); }
    }
    return entry;
  }

  /** Begin fetching lists that may be needed soon; already known ones are left alone. */
  prefetch(keys: string[]) {
    for (const key of keys) {
      const entry = this.entries.get(key);
      if (!entry || !this.fresh(entry)) this.start(key);
    }
  }

  /** The list for the work now on screen; a fresh earlier answer or request in flight is reused. `signal`
   *  only stops this caller from waiting: a shared request keeps going for the next visit. */
  get(key: string, signal: AbortSignal, refresh = false): Promise<TrailerList> {
    let entry = this.entries.get(key);
    if (refresh || !entry || !this.fresh(entry)) { entry?.abort.abort(); entry = this.start(key); }
    const promise = entry.promise;
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      if (signal.aborted) return stop();
      signal.addEventListener("abort", stop, { once: true });
      promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  }

  dispose() {
    for (const entry of this.entries.values()) entry.abort.abort();
    this.entries.clear();
  }
}
