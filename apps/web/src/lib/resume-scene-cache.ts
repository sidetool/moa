import { PROFILE_CHANGED, currentProfileId, fetchResumeScene } from "./api";
import { PROFILE_KEY } from "./current-profile";
import { RESUME_SCENES_CHANGED, sceneSessionState } from "../player/playback/resume-scene";

/**
 * Continue Watching scenes are private (no-store), so the browser cache cannot keep them.
 * Keep decoded object URLs for this page session instead: returning Home shows them at once.
 * Keys carry account, profile, episode, save time and position, so a newer save is a new entry.
 */
const LIMIT = 40;
const scenes = new Map<string, string>();
const pending = new Map<string, Promise<string>>();
let generation = 0;
let reads = new AbortController();

/** A read dropped because the session, profile or stored scenes changed while it ran. */
export class StaleResumeScene extends Error { constructor() { super("stale-resume-scene"); } }

function clear() {
  generation++;
  // Reads of the old generation stop too, so a fresh read never overlaps one that will be thrown away.
  reads.abort(new StaleResumeScene());
  reads = new AbortController();
  for (const url of scenes.values()) URL.revokeObjectURL(url);
  scenes.clear();
  pending.clear();
}
// Another tab removing history rewrites its stored scene keys: drop the images held here, but let reads
// for cards still on screen finish; they belong to this profile and session.
function forgetImages() {
  for (const url of scenes.values()) URL.revokeObjectURL(url);
  scenes.clear();
}
// Sign-out, forgetting scenes and profile switches (this tab or another) drop everything, reads included.
// A sign-out in this tab also lands here as a scene change; reads that finish afterwards fail the
// session check and are not kept.
if (typeof window !== "undefined") {
  window.addEventListener(RESUME_SCENES_CHANGED, forgetImages);
  window.addEventListener(PROFILE_CHANGED, clear);
  window.addEventListener("storage", event => {
    if (event.key?.startsWith("moa.resumeScene:")) forgetImages();
    else if (event.key === null || event.key === "moa.resumeSceneLogout" || event.key === PROFILE_KEY) clear();
  });
}

/** The generation's cancel signal with a 20 s limit, also where `AbortSignal.any` is missing. */
function readSignal() {
  const timeout = AbortSignal.timeout(20_000);
  if (typeof AbortSignal.any === "function") return AbortSignal.any([reads.signal, timeout]);
  const joined = new AbortController(), current = reads.signal;
  const stop = (source: AbortSignal) => () => joined.abort(source.reason);
  if (current.aborted) joined.abort(current.reason);
  else { current.addEventListener("abort", stop(current), { once: true }); timeout.addEventListener("abort", stop(timeout), { once: true }); }
  return joined.signal;
}

export function cachedResumeScene(key: string) {
  const url = scenes.get(key);
  if (url) { scenes.delete(key); scenes.set(key, url); }
  return url;
}

export function loadResumeScene(key: string, path: string, profile: string): Promise<string> {
  const cached = cachedResumeScene(key);
  if (cached) return Promise.resolve(cached);
  const running = pending.get(key);
  if (running) return running;
  const started = generation;
  // Not tied to one card: a swipe or quick navigation keeps the read so the next mount can use it.
  const work = fetchResumeScene(path, profile, readSignal()).then(blob => {
    if (started !== generation || sceneSessionState() !== "current" || currentProfileId() !== profile) throw new StaleResumeScene();
    const url = URL.createObjectURL(blob);
    scenes.set(key, url);
    while (scenes.size > LIMIT) {
      const [oldest, old] = scenes.entries().next().value!;
      scenes.delete(oldest);
      URL.revokeObjectURL(old);
    }
    return url;
  }, error => { throw started !== generation ? new StaleResumeScene() : error; })
    .finally(() => { if (pending.get(key) === work) pending.delete(key); });
  pending.set(key, work);
  return work;
}
