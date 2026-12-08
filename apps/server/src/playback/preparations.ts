import { randomUUID } from 'node:crypto';
import type { ClientCapabilities } from '@moa/shared';
import type { Store } from '../db.js';
import type { Sources, PreparedVideos } from '../sources/service.js';
import type { SourceVideo } from '../sources/extensions/types.js';
import { parseEdl } from './edl.js';
import { parseInlineHls } from './inline-hls.js';

export interface PlaybackRequest {
  episodeId: string;
  location?: 'auto' | 'saved' | 'source';
  capabilities: ClientCapabilities;
  audioTrackId?: string;
  streamId?: string;
  startPosition?: number;
}
interface Entry {
  id: string;
  account: string;
  profile: string;
  device?: string;
  body: PlaybackRequest;
  key: string;
  abort: AbortController;
  expiresAt: number;
  result: Promise<PreparedVideos | undefined>;
  claimed: boolean;
}
const retention = 15_000, pendingLimit = 60_000, expiryMargin = 5_000;

function urlExpiry(address: string): number {
  if (!/^https?:\/\//i.test(address)) return Infinity;
  const params = new URL(address).searchParams;
  let expiry = Infinity;
  for (const [key, value] of params) {
    if (/^(expire|expires|exp)$/i.test(key) && /^\d{1,13}$/.test(value)) {
      const n = Number(value);
      expiry = Math.min(expiry, value.length > 10 ? n : n * 1000);
    }
  }
  for (const prefix of ['X-Amz-', 'X-Goog-']) {
    const date = params.get(prefix + 'Date')?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
    const seconds = params.get(prefix + 'Expires');
    if (date && seconds && /^\d{1,7}$/.test(seconds)) {
      const [, y, m, d, h, min, sec] = date;
      const start = Date.parse(`${y}-${m}-${d}T${h}:${min}:${sec}Z`);
      if (Number.isFinite(start)) expiry = Math.min(expiry, start + Number(seconds) * 1000);
    }
  }
  return expiry;
}

export function candidateUrlDeadline(videos: SourceVideo[]) {
  let until = Infinity;
  const check = (address: string) => { until = Math.min(until, urlExpiry(address) - expiryMargin); };
  const media = (address: string) => {
    if (address.startsWith('edl://')) {
      for (const stream of parseEdl(address)) for (const segment of stream.segments) check(segment.url);
    } else if (address.startsWith('data:')) {
      for (const line of parseInlineHls(address).body.split(/\r?\n/)) {
        if (!line.startsWith('#')) check(line.trim());
        else for (const match of line.matchAll(/\bURI="([^"]+)"/g)) check(match[1]);
      }
    } else check(address);
  };
  for (const v of videos) {
    media(v.url);
    if (v.originalUrl) check(v.originalUrl);
    for (const track of v.audios ?? []) media(track.file);
    for (const track of v.subtitles ?? []) check(track.file);
  }
  return until;
}

/** Holds extraction only. Authorization, progress, stream selection and the session belong to the real POST. */
export class PlaybackPreparations {
  private entry?: Entry;
  private timer?: NodeJS.Timeout;
  constructor(private db: Store, private sources: Sources, private now = Date.now) {}

  private key(account: string, profile: string, body: PlaybackRequest, device?: string) {
    if (body.location === 'saved' || (body.location !== 'source' &&
        this.db.get('SELECT 1 FROM download_assets WHERE episode_id=?', body.episodeId))) return;
    const owner = this.db.get('SELECT kids,pin_hash FROM profiles WHERE id=? AND account_id=?', profile, account);
    const revision = owner && this.sources.videoPreparationKey(body.episodeId);
    if (!revision) return;
    const deviceSettings = device && this.db.get('SELECT value FROM device_settings WHERE account_id=? AND profile_id=? AND device_id=?', account, profile, device)?.value;
    const caps = body.capabilities;
    return JSON.stringify([revision, owner.kids, owner.pin_hash, this.db.settings(profile), deviceSettings,
      body.episodeId, body.location ?? 'auto', body.audioTrackId, body.streamId, caps.h264, caps.hevc,
      caps.av1, caps.vp9, caps.maxHeight, [...(caps.audioCodecs ?? [])].sort()]);
  }

  private valid(row: Entry) {
    return !row.abort.signal.aborted && this.now() < row.expiresAt &&
      row.key === this.key(row.account, row.profile, row.body, row.device);
  }
  private clear(row: Entry) {
    if (this.entry === row) {
      clearInterval(this.timer);
      this.entry = undefined;
    }
  }
  private discard(row: Entry) {
    row.abort.abort();
    this.clear(row);
  }
  profileChanged(account: string, profile: string, device?: string) {
    const row = this.entry;
    if (row && row.account === account && row.device === device && row.profile !== profile && !row.claimed) this.discard(row);
  }
  settingsChanged(account: string, profile: string, device?: string) {
    const row = this.entry;
    if (row && row.account === account && row.profile === profile && (!device || device === row.device)) this.discard(row);
  }
  close() { if (this.entry) this.discard(this.entry); }
  cancel(account: string, profile: string, id: string) {
    const row = this.entry;
    if (row && !row.claimed && row.account === account && row.profile === profile && row.id === id) this.discard(row);
  }

  prepare(account: string, profile: string, body: PlaybackRequest, device?: string) {
    const key = this.key(account, profile, body, device);
    const previous = this.entry;
    if (previous) {
      if (!this.valid(previous)) this.discard(previous);
      else if (previous.account !== account || previous.device !== device || previous.claimed) return { prepareId: null };
      else if (previous.profile === profile && previous.key === key) return { prepareId: previous.id, expiresAt: previous.expiresAt };
      else this.discard(previous);
    }
    if (!key) return { prepareId: null };
    const abort = new AbortController();
    const work = this.sources.tryPrepareVideos(body.episodeId, abort.signal, { account, profile });
    if (!work) return { prepareId: null };
    // In-flight handles can be adopted immediately. Completion tightens this public upper bound.
    const row: Entry = { id: randomUUID(), account, profile, device, body, key, abort, claimed: false,
      expiresAt: this.now() + pendingLimit + retention, result: work };
    this.entry = row;
    row.result = work.then(prepared => {
      if (!prepared.videos.length || !this.valid(row)) return;
      row.expiresAt = Math.min(row.expiresAt, this.now() + retention, candidateUrlDeadline(prepared.videos));
      if (this.now() < row.expiresAt) return prepared;
    }).catch(() => undefined).then(value => {
      if (!value) this.discard(row);
      return value;
    });
    this.timer = setInterval(() => { if (!this.valid(row)) this.discard(row); }, 1000);
    this.timer.unref();
    return { prepareId: row.id, expiresAt: row.expiresAt };
  }

  async adopt(account: string, profile: string, body: PlaybackRequest, id?: string, device?: string) {
    const row = this.entry;
    if (!row || row.account !== account || row.claimed) return;
    if (profile !== row.profile || row.key !== this.key(account, profile, body, device) || !this.valid(row)) {
      if (row.device === device) this.discard(row);
      return;
    }
    if (id !== row.id) return;
    row.claimed = true; // Claim before the first await. Late DELETE cannot abort an adopted foreground request.
    try {
      const prepared = await row.result;
      if (prepared && this.valid(row)) return () => {
        if (!this.valid(row) || (device !== row.device && row.key !== this.key(account, profile, body, device))) return;
        prepared.commit();
        return prepared.videos;
      };
    } finally { this.clear(row); }
  }
}
