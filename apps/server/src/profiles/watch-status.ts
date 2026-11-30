import { randomUUID } from 'node:crypto';
import type { WatchStatusUpdate } from '@moa/shared';
import type { Store } from '../db.js';
import { ApiFailure, now } from '../util.js';

export function watchRevision(db: Store, profile: string, episode: string): string | undefined {
  return db.get('SELECT revision FROM watch_status_revisions WHERE profile_id=? AND episode_id=?', profile, episode)?.revision;
}

export function deleteHistory(db: Store, profile: string, scope: 'media' | 'episode', id: string) {
  const episodes = `SELECT id FROM episodes WHERE ${scope === 'media' ? 'media_id' : 'id'}=?`;
  db.transaction(() => {
    const removed = db.run(`DELETE FROM progress WHERE profile_id=? AND episode_id IN (${episodes})`, profile, id);
    // Fence the entire title, including a player that has not made its first save yet.
    // A retry with no history left preserves the revision issued to a newly opened player.
    const conflict = removed.changes ? 'REPLACE' : 'IGNORE';
    db.run(`INSERT OR ${conflict} INTO watch_status_revisions(profile_id,episode_id,revision)
      SELECT ?,id,? FROM (${episodes})`, profile, randomUUID(), id);
  });
}

export function setWatchStatus(db: Store, profile: string, mediaId: string, update: WatchStatusUpdate) {
  db.transaction(() => {
    const media = db.get(`SELECT m.type, json_extract(m.metadata,'$.live') AS live, s.live AS source_live
      FROM media m LEFT JOIN source_media sm ON sm.media_id=m.id
      LEFT JOIN source_entries s ON s.id=sm.source_id WHERE m.id=?`, mediaId);
    if (!media) throw new ApiFailure(404, 'media-not-found');
    if (media.live || media.source_live) throw new ApiFailure(400, 'live-progress-unavailable');
    if (media.type === 'movie' && update.scope === 'season') throw new ApiFailure(400, 'invalid-watch-scope');

    const single = update.scope === 'episode';
    let episodes = db.all(`SELECT e.id,p.completed,r.revision FROM available_episodes e
      LEFT JOIN progress p ON p.episode_id=e.id AND p.profile_id=?
      LEFT JOIN watch_status_revisions r ON r.episode_id=e.id AND r.profile_id=?
      WHERE e.media_id=? AND ${single ? 'e.id' : 'e.season'}=? ORDER BY e.number,e.id`,
      profile, profile, mediaId, single ? update.episodeId : update.season);
    if (!episodes.length) throw new ApiFailure(404, single ? 'episode-not-found' : 'season-not-found');
    if (!single && update.throughEpisodeId !== undefined) {
      const end = episodes.findIndex(e => e.id === update.throughEpisodeId);
      if (end < 0) throw new ApiFailure(404, 'episode-not-found');
      episodes = episodes.slice(0, end + 1);
    }

    const watched = update.watched !== false;
    const changed = episodes.filter(e => watched ? e.completed !== 1 : e.completed !== null);
    // A season edit supersedes all players in its scope, even a rewatch whose first save is in flight.
    // Retrying an already applied edit retains the same revision and completion times.
    const fenced = (changed.length ? episodes : episodes.filter(e => !e.revision)).map(e => e.id);
    if (fenced.length) db.run(`INSERT OR REPLACE INTO watch_status_revisions(profile_id,episode_id,revision)
      SELECT ?,value,? FROM json_each(?)`, profile, randomUUID(), JSON.stringify(fenced));
    if (!changed.length) return;
    const ids = JSON.stringify(changed.map(e => e.id));
    if (watched) {
      // Remote sources may have no runtime. A real length learned during playback wins.
      // Replacing the previous progress row also invalidates its associated resume scene.
      db.run(`INSERT OR REPLACE INTO progress(profile_id,episode_id,position,duration,completed,updated_at)
        SELECT ?,e.id,COALESCE(NULLIF(p.duration,0),e.duration),COALESCE(NULLIF(p.duration,0),e.duration),1,?
        FROM episodes e LEFT JOIN progress p ON p.episode_id=e.id AND p.profile_id=?
        WHERE e.id IN (SELECT value FROM json_each(?))`, profile, now(), profile, ids);
    } else {
      db.run('DELETE FROM progress WHERE profile_id=? AND episode_id IN (SELECT value FROM json_each(?))', profile, ids);
    }
  });
}
