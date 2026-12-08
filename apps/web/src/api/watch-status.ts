import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { WatchStatusUpdate } from '@moa/shared';
import { mediaKey } from './detail-intent';
import { api, currentProfileId } from '../lib/api';

// Cancel a still-pending first GET too. It may have read the state before the edit.
async function refreshWatchViews(client: QueryClient, profile: string, mediaId: string) {
  const affected = { predicate: ({ queryKey: key }: { queryKey: readonly unknown[] }) => {
    switch (key[0]) {
      case 'home': case 'search': return key[2] === profile;
      case 'history': case 'watchlist': case 'source-popularity': return key[1] === profile;
      case 'grouped-cards': return key[3] === profile;
      case 'media-list': case 'recommendations': case 'title-group': case 'franchise': return true;
      default: return false;
    }
  } };
  const detail = { queryKey: mediaKey(mediaId, profile), exact: true };
  await Promise.all([client.cancelQueries(detail), client.cancelQueries(affected)]);
  if (currentProfileId() !== profile) return;
  void client.invalidateQueries(affected);
  await client.invalidateQueries(detail);
}

const changeKey = (profile: string) => 'moa.watchStatus:' + profile;

export function listenForWatchStatus(client: QueryClient) {
  const receive = (event: StorageEvent) => {
    const profile = currentProfileId();
    if (profile && event.key === changeKey(profile) && event.newValue) {
      void refreshWatchViews(client, profile, event.newValue);
    }
  };
  window.addEventListener('storage', receive);
  return () => window.removeEventListener('storage', receive);
}

export function useWatchStatus(mediaId: string) {
  const client = useQueryClient();
  const profile = currentProfileId();
  return useMutation({
    mutationKey: ['watch-status', profile, mediaId],
    scope: { id: JSON.stringify(['watch-status', profile, mediaId]) },
    mutationFn: (update: WatchStatusUpdate) => {
      if (!profile || currentProfileId() !== profile) throw new DOMException('Profile changed', 'AbortError');
      return api<void>(`/media/${encodeURIComponent(mediaId)}/watch-status`, { method: 'PUT', body: update });
    },
    onSuccess: async () => {
      if (!profile) return;
      try {
        localStorage.setItem(changeKey(profile), mediaId);
        localStorage.removeItem(changeKey(profile));
      } catch { /* Queries also refresh when the page is reopened. */ }
      if (currentProfileId() === profile) await refreshWatchViews(client, profile, mediaId);
    },
  });
}
