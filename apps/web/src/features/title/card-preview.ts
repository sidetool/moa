import type { MediaCard, MediaDetail } from "@moa/shared";
import { PROFILE_CHANGED, PROFILE_KEY, currentProfileId } from "../../lib/current-profile";

/** History state a card link carries to the detail page; season switches add their own fields.
 *  The card itself never enters history: `cardRef` points into this tab's memory, owned by one profile. */
export interface TitleLinkState { cardRef?: string; episodes?: boolean; season?: number }

// Links build their state while rendering, so one card object keeps one reference across renders.
const LIMIT = 1000;
const cards = new Map<string, { profile: string; card: MediaCard }>();
const refs = new WeakMap<MediaCard, { profile: string; ref: string }>();
let counter = 0;
// Once another tab switches the profile, cards already drawn here may belong to the previous one,
// and the profile id alone cannot tell. Stop handing cards on until this tab picks a profile itself.
let foreign = false;

const RULES_KEY = "moa.profileRules";

/** A profile's kids setting, PIN or lock changed: every tab drops held cards, and tabs other than this
 *  one stop handing cards on until they pick a profile, since what they show predates the change. */
export function clearLinkedCards() {
  cards.clear();
  try { localStorage.setItem(RULES_KEY, `${Date.now()}-${Math.random().toString(36).slice(2)}`); } catch { /* private mode */ }
}

if (typeof window !== "undefined") {
  window.addEventListener(PROFILE_CHANGED, () => { cards.clear(); foreign = false; });
  window.addEventListener("storage", event => {
    if (event.key === PROFILE_KEY || event.key === RULES_KEY || event.key === null) { cards.clear(); foreign = true; }
  });
}

/** What a card already knows, handed to the title it opens. Only the representative's own fields are
 *  passed on; an opened group member gets the artwork and words, never another title's episodes. */
export function cardState(card: MediaCard): TitleLinkState {
  const profile = currentProfileId();
  if (!profile || foreign) return {};
  const known = refs.get(card);
  if (known?.profile === profile && cards.has(known.ref)) return { cardRef: known.ref };
  const cardRef = `${Date.now().toString(36)}-${(++counter).toString(36)}`;
  refs.set(card, { profile, ref: cardRef });
  cards.set(cardRef, { profile, card });
  while (cards.size > LIMIT) cards.delete(cards.keys().next().value!);
  return { cardRef };
}

/** The card a history entry refers to, only for the profile that opened it. Going back after a profile
 *  switch, a sign-out or a reload finds nothing and the page waits for its own read. */
export function linkedCard(state: unknown): MediaCard | undefined {
  const ref = (state as TitleLinkState | null)?.cardRef;
  const entry = ref ? cards.get(ref) : undefined;
  if (!entry || foreign) return undefined;
  if (entry.profile !== currentProfileId()) { cards.clear(); return undefined; }
  return entry.card;
}

/** The card's preview episodes, when they include the play target and (with `id`) belong to that title.
 *  The preview follows the edition the card opens, which may be a group member rather than `card.id`. */
export function cardEpisodes(card: MediaCard | undefined, id?: string) {
  const preview = card?.episodePreview;
  if (!preview?.episodes.length || (id !== undefined && preview.episodes.some(episode => episode.mediaId !== id))) return undefined;
  const target = preview.playTarget && preview.episodes.some(episode => episode.id === preview.playTarget!.episodeId) ? preview.playTarget : null;
  return { season: preview.season, episodes: preview.episodes, playTarget: target };
}

/** A detail shaped from the card while the full read is on its way. `seasons` holds at most the preview
 *  slice, so callers must treat it as partial (no counts, no season tools, no batch actions). */
export function previewDetail(card: MediaCard | undefined, id: string): MediaDetail | undefined {
  if (!card) return undefined;
  const own = card.id === id || card.resumeMediaId === id;
  if (!own) return undefined;
  const episodes = cardEpisodes(card, id);
  return {
    ...card, id, episodePreview: undefined,
    seasons: episodes ? [{ number: episodes.season, title: "", episodes: episodes.episodes }] : [],
    playTarget: episodes?.playTarget ?? null
  };
}

/** Where a play button can go without waiting for the detail: the server's resume target, else the
 *  preview's play target. Undefined means only the detail can tell. */
export function directWatchPath(card: MediaCard) {
  const target = cardEpisodes(card)?.playTarget;
  return target ? `/watch/${encodeURIComponent(target.episodeId)}` : undefined;
}
