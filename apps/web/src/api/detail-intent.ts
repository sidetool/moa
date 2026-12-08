import type { Query, QueryClient } from '@tanstack/react-query';
import type { MediaDetail } from '@moa/shared';
import { api, currentProfileId } from '../lib/api';

export const mediaKey = (id: string, profile = currentProfileId()) => ['media', id, profile] as const;

export async function readMedia(id: string, profile: string | null, signal: AbortSignal, intent = false) {
  if (currentProfileId() !== profile) throw new DOMException('Profile changed', 'AbortError');
  const result = await api<MediaDetail>('/media/' + encodeURIComponent(id), { signal, profileId: profile ?? undefined, detailIntent: intent });
  signal.throwIfAborted();
  if (currentProfileId() !== profile) throw new DOMException('Profile changed', 'AbortError');
  return result;
}

interface Ticket {
  client: QueryClient; query?: Query; id: string; profile: string; claimed: boolean; result?: MediaDetail; readyAt?: number;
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
      held.readyAt = Date.now();
      return held.result;
    } catch (error) {
      // A real navigation may already be observing the spare-lane request when admission fails.
      if (signal.aborted || ticket !== held || (!held.claimed && !client.getQueryCache().find({ queryKey, exact: true })?.getObserversCount())) throw error;
      return readMedia(id, profile, signal);
    }
  } });
  held.query = client.getQueryCache().find({ queryKey, exact: true });
}

export function claimDetail(id: string) {
  if (ticket?.id !== id || ticket.profile !== currentProfileId()) return false;
  ticket.claimed = true;
  return true;
}

// useMedia normally revalidates on every mount. Only a newly selected, just-completed
// speculative read can satisfy that mount without another GET.
export function detailMountPolicy(id: string, profile: string | null, data: unknown, invalidated: boolean) {
  return ticket?.claimed && ticket.id === id && ticket.profile === profile && !invalidated &&
    ticket.result === data && ticket.readyAt !== undefined && Date.now() - ticket.readyAt < 5000 ? false : 'always';
}

export function releaseDetail(leaveRoute = false) {
  const held = ticket;
  if (!held || (held.claimed && !leaveRoute)) return;
  ticket = undefined;
  if (held.claimed) return; // The detail observer owns the query after navigation.
  const queryKey = mediaKey(held.id, held.profile);
  const query = held.client.getQueryCache().find({ queryKey, exact: true });
  if (query && query === held.query && !query.getObserversCount() && (query.state.data === undefined || query.state.data === held.result)) {
    held.client.removeQueries({ queryKey, exact: true }); // Also aborts the pending HTTP read.
  }
}
