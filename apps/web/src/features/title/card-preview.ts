import type { MediaCard, MediaDetail } from "@moa/shared";

/** History state a card link carries to the detail page; season switches add their own fields. */
export interface TitleLinkState { card?: MediaCard; episodes?: boolean; season?: number }

/** What a card already knows, handed to the title it opens. Only the representative's own fields are
 *  passed on; an opened group member gets the artwork and words, never another title's episodes. */
export const cardState = (card: MediaCard): TitleLinkState => ({ card });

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
