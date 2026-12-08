/** The profile this tab acts as. Kept apart from the API client so small modules can read it. */
export const PROFILE_KEY = "moa.profile";

export function currentProfileId(): string | null {
  try { return localStorage.getItem(PROFILE_KEY); } catch { return null; }
}

export function setCurrentProfileId(id: string | null) {
  try {
    if (id) localStorage.setItem(PROFILE_KEY, id);
    else localStorage.removeItem(PROFILE_KEY);
  } catch { /* private mode */ }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(PROFILE_CHANGED));
}
/** Same-tab profile switches; other tabs see the storage event for `moa.profile`. */
export const PROFILE_CHANGED = "moa:profile-changed";
