import type { QueryClient } from '@tanstack/react-query';
import type { MediaDetail, PlaybackSession } from '@moa/shared';
import { currentProfileId } from '../../lib/api';
import { isHlsSession, loadHls } from './engine';
import { canPreloadPlayback } from './next-preparation';

const hintKey = 'moa.lastPlaybackFormat';
type FormatHint = { profile: string | null; mediaId: string; episodeId: string; next?: string; hls: boolean };

/** Only the last session in this tab. No stream URLs or extra catalogue reads. */
export function rememberPlaybackFormat(session: PlaybackSession) {
  const hint: FormatHint = { profile: currentProfileId(), mediaId: session.mediaId, episodeId: session.episodeId,
    next: session.next?.episodeId, hls: isHlsSession(session) };
  try { sessionStorage.setItem(hintKey, JSON.stringify(hint)); } catch { /* optional hint */ }
}

export function preloadEpisodeHls(episodeId: string, client: QueryClient) {
  if (!canPreloadPlayback()) return;
  let hint: FormatHint | null = null;
  try { hint = JSON.parse(sessionStorage.getItem(hintKey) ?? 'null'); } catch { /* optional hint */ }
  if (hint?.profile !== currentProfileId()) hint = null;
  const likely = hint && (hint.episodeId === episodeId || hint.next === episodeId) ? hint.hls : client.getQueriesData<MediaDetail>({ queryKey: ['media'] }).some(([, media]) => {
    if (!media) return false;
    // ffprobe labels both MKV and WebM "matroska,webm"; H.264/HEVC exclude direct WebM.
    const file = media.fileInfo;
    const needsHls = file && (/^(avi|mpegts|mpeg|asf)$/.test(file.container)
      || file.container.includes('matroska') && ['h264', 'hevc'].includes(file.video));
    const expected = hint?.mediaId === media.id ? hint.hls : media.badge === 'LIVE' || needsHls;
    return expected && media.seasons?.some(season => season.episodes.some(episode => episode.id === episodeId));
  });
  if (likely) void loadHls().catch(() => {});
}
