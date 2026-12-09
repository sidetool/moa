import { MAX_RESUME_SCENE_LENGTH, PROFILE_HEADER, type PlaybackSession, type Profile, type ProgressUpdate } from "@moa/shared";
import { transformPluginCatalog } from '../features/plugins/plugin-hooks';
import { clearResumeScenes } from '../player/playback/resume-scene';
import { deviceId } from './device-id';
import { PROFILE_CHANGED, currentProfileId, setCurrentProfileId } from "./current-profile";

export const hasLoginGate = document.querySelector('meta[name="moa-auth"]')?.getAttribute("content") === "enabled";

export { PROFILE_CHANGED, currentProfileId, setCurrentProfileId };

export class ApiError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message || code);
  }
}

type Json = Record<string, unknown> | unknown[];

type ApiInit = { method?: string; body?: Json; signal?: AbortSignal; keepalive?: boolean; profileId?: string; detailIntent?: boolean };
export const api = <T>(path: string, init: ApiInit = {}) => request<T>(`/api${path}`, init, false);
export const authApi = <T>(path: string, init: ApiInit = {}) => request<T>(`/__moa/api${path}`, init, true);

// Browsers cap in-flight keepalive bodies at 64 KiB in total; progress keeps a little room for small
// requests (settings, shorts). A second exit save already in flight drops its still instead.
const KEEPALIVE_PROGRESS_BYTES = 60 * 1024;
const SMALL_SCENE_LENGTH = 56 * 1024;
const smallSceneSessions = new WeakSet<PlaybackSession>();
let pendingProgressBytes = 0;

export function progressSceneLimit(session: PlaybackSession, keepalive: boolean) {
  return keepalive || smallSceneSessions.has(session) ? SMALL_SCENE_LENGTH : MAX_RESUME_SCENE_LENGTH;
}

export async function postProgress(session: PlaybackSession, update: Pick<ProgressUpdate, 'position' | 'duration' | 'scene'>, keepalive: boolean) {
  const { episodeId, watchRevision, continueVisibility } = session;
  const body = { ...update, episodeId, watchRevision, continueVisibility };
  let bytes = 0;
  if (keepalive || smallSceneSessions.has(session)) {
    bytes = new Blob([JSON.stringify(body)]).size;
    if (body.scene && bytes + (keepalive ? pendingProgressBytes : 0) > KEEPALIVE_PROGRESS_BYTES) {
      delete body.scene;
      bytes = new Blob([JSON.stringify(body)]).size;
    }
  }
  if (keepalive) pendingProgressBytes += bytes;
  try {
    // Register keepalive with fetch during pagehide itself, while the document is still alive.
    await api('/progress', { method: 'POST', body, keepalive });
  } catch (error) {
    // Retrying this position can race a newer save (including a backwards seek).
    if (error instanceof ApiError && error.status === 413) smallSceneSessions.add(session);
    throw error;
  } finally {
    if (keepalive) pendingProgressBytes -= bytes;
  }
}

export async function fetchResumeScene(path: string, profile: string, signal: AbortSignal) {
  if (!/^\/api\/resume-scenes\/[a-zA-Z0-9-]+$/.test(path) || currentProfileId() !== profile) throw new Error('invalid-resume-scene');
  const response = await fetch(path, {
    headers: { Accept: 'image/jpeg', [PROFILE_HEADER]: profile, 'X-Moa-Device': deviceId() },
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
  });
  if (!response.ok) await handleError(response, profile);
  if (response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg') throw new Error('invalid-resume-scene');
  const blob = await response.blob();
  if (!blob.size || blob.size > MAX_RESUME_SCENE_LENGTH) throw new Error('invalid-resume-scene');
  return blob;
}

let redirectingToLogin = false;
function redirectToLogin(next?: string) {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  clearResumeScenes();
  if (next) window.location.replace(`/__moa/login?next=${encodeURIComponent(next)}`);
  else window.location.assign('/__moa/login');
}
// A restored page can receive a new session expiry after a trip through the back-forward cache.
window.addEventListener('pageshow', event => { if (event.persisted) redirectingToLogin = false; });

export function finishLogout() {
  redirectToLogin();
}

async function request<T>(path: string, init: ApiInit, auth: boolean): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", 'X-Moa-Device': deviceId() };
  const profile = init.profileId ?? currentProfileId();
  if (profile && !auth) headers[PROFILE_HEADER] = profile;
  if (init.detailIntent) headers['X-Moa-Detail-Intent'] = '1';
  const mutation = !['GET', 'HEAD'].includes(init.method ?? 'GET');
  if (auth) headers['X-Moa-Request'] = '1';
  const body = init.body ?? (auth && mutation ? {} : undefined);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch(path, {
    method: init.method ?? "GET",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: init.signal,
    keepalive: init.keepalive,
    credentials: "same-origin"
  });
  if (response.status === 204) return undefined as T;
  if (!response.ok && init.detailIntent) throw new ApiError(response.status, 'detail-intent-unavailable');
  if (!response.ok) await handleError(response, profile);
  const data = await response.json().catch(() => ({}));
  return (!auth && currentProfileId() === profile ? await transformPluginCatalog(path, data, profile) : data) as T;
}

/** Replace a profile's picture with an already cropped image. The response is the updated profile. */
export async function uploadProfilePhoto(id: string, image: Blob): Promise<Profile> {
  const profile = currentProfileId();
  const headers: Record<string, string> = { Accept: "application/json", "Content-Type": image.type || "image/jpeg", 'X-Moa-Device': deviceId() };
  if (profile) headers[PROFILE_HEADER] = profile;
  const response = await fetch(`/api/profiles/${encodeURIComponent(id)}/photo`, { method: "PUT", headers, body: image, credentials: "same-origin" });
  if (!response.ok) await handleError(response, profile);
  return response.json() as Promise<Profile>;
}

async function handleError(response: Response, profile: string | null): Promise<never> {
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && data?.error === "login-required") {
    redirectToLogin(location.pathname + location.search + location.hash);
  }
  if (response.status === 401 && profile === currentProfileId() && ["profile-required", "profile-locked"].includes(data?.error)) {
    setCurrentProfileId(null);
    window.dispatchEvent(new Event("moa:profile-required"));
  }
  if (response.status === 403 && data?.error === 'admin-required') {
    window.dispatchEvent(new Event('moa:admin-required'));
  }
  throw new ApiError(response.status, data?.error ?? "http-error", data?.message);
}

// TMDB serves fixed widths; posters and backdrops have different ladders.
const TMDB = /^(https:\/\/image\.tmdb\.org\/t\/p\/)(w\d+|original)(\/.+)$/;
const TMDB_LADDERS: Record<string, number[]> = { w500: [342, 500, 780], w1280: [300, 780, 1280] };

/** Image URLs from the API may take a width hint for server-side resizing. */
export function sized(url: string | undefined, width: number): string | undefined {
  if (!url) return undefined;
  const tmdb = TMDB.exec(url);
  if (tmdb) {
    const ladder = TMDB_LADDERS[tmdb[2]];
    if (!ladder) return url;
    return `${tmdb[1]}w${ladder.find(w => w >= width) ?? ladder[ladder.length - 1]}${tmdb[3]}`;
  }
  if (!url.startsWith("/api/images/")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}w=${width}`;
}
