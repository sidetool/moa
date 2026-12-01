import { useSyncExternalStore } from 'react';
import { PROFILE_HEADER } from '@moa/shared';
import { deviceId } from '../../lib/device-id';
import { api, currentProfileId } from '../../lib/api';
import { detectCapabilities } from './engine';

type Connection = EventTarget & { saveData?: boolean };
const connection = () => (navigator as Navigator & { connection?: Connection }).connection;
export const canPreloadPlayback = () => !document.hidden && !connection()?.saveData;
function subscribe(listener: () => void) {
  const network = connection();
  document.addEventListener('visibilitychange', listener);
  network?.addEventListener('change', listener);
  return () => {
    document.removeEventListener('visibilitychange', listener);
    network?.removeEventListener('change', listener);
  };
}
export const useCanPreloadPlayback = () => useSyncExternalStore(subscribe, canPreloadPlayback);

type Ticket = { prepareId: string; expiresAt: number };
type Preparation = { profile: string | null; episodeId: string; ticket?: Ticket; transferring: boolean };

// The server may return the same ticket on a repeated prepare. Finish retiring it before
// another speculative POST, including a rapid exit and re-entry to the watch route.
let pending: Promise<void> = Promise.resolve();
async function discard(id: string, profile: string | null) {
  await fetch(`/api/playback/prepare/${encodeURIComponent(id)}`, {
    method: 'DELETE', keepalive: true, credentials: 'same-origin', signal: AbortSignal.timeout(6000),
    headers: { 'X-Moa-Device': deviceId(), ...(profile ? { [PROFILE_HEADER]: profile } : {}) },
  });
}

/** Owned by the watch route, across its episode-keyed players. Only explicit next navigation transfers ownership. */
export class NextPreparation {
  private current?: Preparation;

  start(episodeId: string, compatible: boolean) {
    this.cancel();
    const entry: Preparation = { profile: currentProfileId(), episodeId, transferring: false };
    this.current = entry;
    // Keep reading the acknowledgement even if the viewer leaves: a late id must also be retired.
    pending = pending.then(async () => {
      if (this.current !== entry || currentProfileId() !== entry.profile || !canPreloadPlayback()) return;
      const result = await api<Ticket | { prepareId: null }>('/playback/prepare', {
        method: 'POST', signal: AbortSignal.timeout(8000), body: { episodeId, capabilities: detectCapabilities(compatible) },
      });
      if (!result?.prepareId) return;
      if (this.current === entry) entry.ticket = result;
      else await discard(result.prepareId, entry.profile);
    }).catch(() => {});
    return () => { if (this.current === entry && !entry.transferring) this.cancel(); };
  }

  transfer(episodeId: string) {
    if (this.current?.episodeId === episodeId) this.current.transferring = true;
  }

  take(episodeId: string) {
    const entry = this.current;
    if (entry?.transferring && entry.profile === currentProfileId() && canPreloadPlayback() &&
        entry.episodeId === episodeId && entry.ticket && entry.ticket.expiresAt > Date.now()) {
      this.current = undefined;
      return entry.ticket.prepareId;
    }
    // An unacknowledged preparation never makes the foreground POST wait.
    this.cancel();
    return undefined;
  }

  cancel() {
    const entry = this.current;
    this.current = undefined;
    const ticket = entry?.ticket;
    if (ticket) pending = pending.then(() => discard(ticket.prepareId, entry.profile)).catch(() => {});
  }
}
