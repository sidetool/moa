/** A profile's own picture is stored on the server; the avatar field names it by content hash. */
export const isPhotoAvatar = (avatar?: string | null): avatar is string => !!avatar && /^photo:[0-9a-f]{16}$/.test(avatar);

// The mock API cannot answer plain <img> requests, so it registers object URLs here.
const overrides = new Map<string, string>();
export function overrideProfilePhoto(avatar: string, url: string) { overrides.set(avatar, url); }

/** The hash in the URL changes with the picture, so the server can let browsers keep it. */
export function profilePhotoUrl(id: string, avatar: string) {
  return overrides.get(avatar) ?? `/api/profiles/${encodeURIComponent(id)}/photo?v=${avatar.slice("photo:".length)}`;
}

/** Longest side of the square sent to the server; it stores a smaller copy. */
export const PHOTO_UPLOAD_SIZE = 512;
