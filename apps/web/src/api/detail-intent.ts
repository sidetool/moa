import { QueryObserver, type Query, type QueryClient } from '@tanstack/react-query';
import type { MediaDetail } from '@moa/shared';
import { api, currentProfileId } from '../lib/api';

export const mediaKey = (id: string, profile = currentProfileId()) => ['media', id, profile] as const;

export async function readMedia(id: string, profile: string | null, signal: AbortSignal, intent = false) {
  if (currentProfileId() !== profile) throw new DOMException('Profile changed', 'AbortError');
  const result = await api<MediaDetail>('/media/' + encodeURIComponent(id), { signal, profileId: profile ?? undefined, detailIntent: intent });
  if (signal.aborted) throw new DOMException('Detail read aborted', 'AbortError');
  if (currentProfileId() !== profile) throw new DOMException('Profile changed', 'AbortError');
  return result;
}

interface Ticket {
  client: QueryClient;
  query?: Query;
  id: string;
  profile: string;
  claimed: boolean;
  unsubscribe?: () => void;
  result?: MediaDetail;
}
let ticket: Ticket | undefined;
let starts: number[] = [];

export function prepareDetail(client: QueryClient, id: string, profile: string) {
  if (profile !== currentProfileId() || ticket) return;
  const queryKey = mediaKey(id, profile);
  const previous = client.getQueryCache().find({ queryKey, exact: true });
  if (previous?.state.data !== undefined || previous?.state.fetchStatus === 'fetching' || previous?.getObserversCount()) return;
  const now = Date.now();
  starts = starts.filter(start => now - start < 60_000);
  if (starts.length >= 2) return;
  starts.push(now);
  const held: Ticket = { client, id, profile, claimed: false };
  ticket = held;
  void client.prefetchQuery({ queryKey, retry: false, networkMode: 'always', queryFn: async ({ signal }) => {
    try {
      held.result = await readMedia(id, profile, signal, true);
      return held.result;
    } catch (error) {
      // A real navigation may already be observing the spare-lane request when admission fails.
      const selected = (ticket === held && held.claimed) || held.query?.getObserversCount();
      if (signal.aborted || !selected) throw error;
      return readMedia(id, profile, signal);
    }
  } }).finally(() => endHandoff(held));
  held.query = client.getQueryCache().find({ queryKey, exact: true });
}

function endHandoff(held: Ticket) {
  held.unsubscribe?.();
  held.unsubscribe = undefined;
}

export function claimDetail(id: string) {
  if (ticket?.id !== id || ticket.profile !== currentProfileId()) return false;
  if (!ticket.claimed && ticket.query?.state.fetchStatus === 'fetching') {
    // Keep the flight observed as route observers mount or briefly unsubscribe
    // (e.g. StrictMode). Release on settlement or on navigation away.
    const observer = new QueryObserver(ticket.client, { queryKey: mediaKey(id, ticket.profile), enabled: false });
    ticket.unsubscribe = observer.subscribe(() => {});
  }
  ticket.claimed = true;
  return true;
}

// A selected result follows the query's normal stale time and invalidation rules.
// Other mounts keep useMedia's unconditional revalidation.
export function detailMountPolicy(id: string, profile: string | null, data: unknown) {
  return ticket?.claimed && ticket.id === id && ticket.profile === profile &&
    ticket.result !== undefined && ticket.result === data ? true : 'always';
}

export function releaseDetail(leaveRoute = false) {
  const held = ticket;
  if (!held || (held.claimed && !leaveRoute)) return;
  ticket = undefined;
  endHandoff(held);
  if (held.claimed) return; // The detail observer owns the query after navigation.
  const queryKey = mediaKey(held.id, held.profile);
  const query = held.client.getQueryCache().find({ queryKey, exact: true });
  if (query && query === held.query && !query.getObserversCount() && (query.state.data === undefined || query.state.data === held.result)) {
    held.client.removeQueries({ queryKey, exact: true }); // Also aborts the pending HTTP read.
  }
}
