const ORIGINAL_AUDIO = 100;
const EXTRACTOR_DEFAULT = 50;
const dubbed = /\b(?:dubbed|auto[- ]dub(?:bed)?)\b/i;

// The pinned extractor uses 10 for original, 5 for the player's default, and -1 for unspecified.
export function audioPriority(note: unknown, preference?: unknown, isDefault = false, hint = 0): number {
  const label = typeof note === 'string' ? note : '';
  const pref = typeof preference === 'number' && Number.isFinite(preference) ? preference : 0;
  if (!dubbed.test(label) && (/\boriginal\b/i.test(label) || pref >= 10 || hint === ORIGINAL_AUDIO)) return ORIGINAL_AUDIO;
  if (isDefault) return 60;
  if (/\bdefault\b/i.test(label) || pref === 5 || hint === EXTRACTOR_DEFAULT) return EXTRACTOR_DEFAULT;
  return Math.max(0, Math.min(pref, 9), hint === ORIGINAL_AUDIO ? 0 : hint);
}

export function formatAudioPriority(format: {format_note?: string; language_preference?: number; url?: string}) {
  // Some HTTPS formats label only the language but carry the audio role in the media URL.
  const tags = typeof format.url === 'string' ? URL.parse(format.url)?.searchParams.get('xtags') : undefined;
  const role = tags?.match(/(?:^|:)acont=([\w-]+)/)?.[1] ?? '';
  const note = format.format_note ?? '';
  // A single unlabelled HLS track is routinely named "Default, low" or "Default, high".
  return audioPriority(`${role} ${/^default, (?:low|medium|high)$/i.test(note) ? '' : note}`, format.language_preference);
}

export type AudioHints = ReadonlyMap<string, number>;
