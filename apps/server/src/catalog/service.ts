import type { Episode, EpisodeProgress, MediaCard, MediaDetail, MetadataCandidate, SearchGroup, HomeResponse, HistoryEntry, MediaType, Page, ProviderRef, Row } from '@moa/shared';
import { DetailPolicy } from './detail-policy.js';
import { KidsPolicy } from '../profiles/kids.js';
import { Store } from '../db.js';
import { ApiFailure, normalize } from '../util.js';
import { continueScenes } from '../profiles/resume-scenes.js';
import { continueTarget, playTarget, summary } from '../profiles/progress.js';
import { videoStream, type Probe } from '../playback/probe.js';
import { overlayCard, overlayDetail } from '../metadata/tmdb.js';

export const LOCAL_PROVIDER: ProviderRef = { id: 'local', name: '로컬 라이브러리', kind: 'local' };
export function episodeProgress(row: Record<string, any>): EpisodeProgress {
  return { position: row.position, duration: row.duration, completed: Boolean(row.completed), updatedAt: row.updated_at };
}
export class Catalog {
  /** Set when TMDB is configured; detail responses then report the link state. */
  metadata = false;
  kids: KidsPolicy;
  readonly details: DetailPolicy;
  constructor(public db: Store) {
    this.kids = new KidsPolicy(db);
    this.details = new DetailPolicy(db);
  }
  private episodeListing(id: string, profile: string) {
    const available: Episode[] = [], history: Episode[] = [];
    const rows = this.db.all(`SELECT e.*,p.position,p.duration AS progress_duration,p.completed,p.updated_at,w.episode_id AS withdrawn
      FROM episodes e LEFT JOIN progress p ON p.episode_id=e.id AND p.profile_id=?
      LEFT JOIN withdrawn_episodes w ON w.episode_id=e.id
      WHERE e.media_id=? ORDER BY e.season,e.number,e.id`, profile,id);
    for (const e of rows) {
      const p = e.updated_at !== null ? { ...e, duration: e.progress_duration } : undefined;
      const episode: Episode = { id: e.id, mediaId: e.media_id, season: e.season, number: e.number, title: e.title, duration: e.duration, ...(e.thumb ? { thumb: e.thumb } : {}), ...(p ? { progress: episodeProgress(p) } : {}) };
      if (!e.withdrawn) available.push(episode);
      if (episode.progress) history.push(episode);
    }
    return { available, history };
  }
  episodes(id: string, profile: string) { return this.episodeListing(id, profile).available; }
  card(row: Record<string, any>, profile: string, listing = this.episodeListing(row.id, profile)): MediaCard {
    const { poster, backdrop, year, genres, provider, live } = JSON.parse(row.metadata);
    const episodes = listing.available;
    const resume = !live ? continueTarget(episodes, row.type === 'movie', listing.history) : null;
    const current = resume && episodes.find(e => e.id === resume.episodeId);
    return overlayCard(this.db, { id: row.id, title: this.db.displayTitle(row.id, row.title), type: row.type, provider: provider || LOCAL_PROVIDER, ...(live ? { badge: "LIVE" } : {}), addedAt: row.added_at,
      ...(poster ? { poster } : {}), ...(backdrop ? { backdrop } : {}), ...(year ? { year } : {}), ...(genres?.length ? { genres } : {}),
      ...(row.type !== 'movie' ? { episodeCount: episodes.length } : {}),
      inWatchlist: Boolean(this.db.get('SELECT 1 FROM watchlist WHERE profile_id=? AND media_id=?', profile, row.id)),
      ...(resume ? { resume } : {}),
      ...(current?.progress && !current.progress.completed && current.progress.position > 0
        ? { progress: summary(current, current.progress, row.type === 'movie') } : {}),
    }, !provider || provider.kind === 'local', episodes);
  }
  cards(profile: string, type?: MediaType): MediaCard[] {
    return this.kids.filter(this.db.all(`SELECT * FROM media ${type ? 'WHERE type=?' : ''} ORDER BY added_at DESC,id`, ...(type ? [type] : [])), profile).map(m => this.card(m, profile));
  }
  detail(id: string, profile: string): MediaDetail {
    const row = this.db.get('SELECT * FROM media WHERE id=?', id);
    if (!row) throw new ApiFailure(404, 'media-not-found');
    this.kids.assert(id, profile);
    const listing = this.episodeListing(id, profile), episodes = listing.available, meta = JSON.parse(row.metadata);
    const seasons = [...new Set(episodes.map(e => e.season))].map(number => ({ number, title: `시즌 ${number}`, episodes: episodes.filter(e => e.season === number) }));
    const target = playTarget(episodes, row.type === 'movie', listing.history);
    const file = target && this.db.get('SELECT * FROM files WHERE episode_id=?', target.episodeId);
    const probe: Probe | undefined = file && JSON.parse(file.probe);
    const video = probe && videoStream(probe);
    const local = !meta.provider || meta.provider.kind === 'local';
    const base: MediaDetail = { ...this.card(row, profile, listing), ...meta, seasons, playTarget: target,
      ...(row.type === 'movie' ? { runtime: episodes[0]?.duration } : {}),
      ...(file && probe && video ? { fileInfo: { container: probe.container, video: video.codec_name || '', audio: probe.streams.filter(s => s.codec_type === 'audio').map(s => s.codec_name).join(', '), resolution: `${video.width}×${video.height}`, size: file.size } } : {}),
    };
    const detail = overlayDetail(this.db, overlayCard(this.db, base, local), local, this.metadata);
    if (detail.similar) detail.similar = this.kids.candidates(detail.similar, profile);
    return detail;
  }
  watchlist(profile: string): MediaCard[] {
    return this.kids.filter(this.db.all('SELECT m.* FROM media m JOIN watchlist w ON w.media_id=m.id WHERE w.profile_id=? ORDER BY w.added_at DESC', profile), profile).map(m => this.card(m, profile));
  }
  home(profile: string, type?: MediaType, providers?: string[], continueScope: 'tab' | 'all' = 'tab', watchlistScope: 'tab' | 'all' = 'tab', groupContinue?: (recent: MediaCard[], candidates: Record<string, any>[]) => MediaCard[]): HomeResponse {
    const allowed = (c: MediaCard) => providers ? providers.includes(c.provider.id) : c.provider.kind !== "local";
    const allRows = this.kids.filter(this.db.all(`SELECT * FROM media ${type ? 'WHERE type=?' : ''} ORDER BY added_at DESC,id`, ...(type ? [type] : [])), profile);
    const selectedRows = allRows.filter(row => { const provider = JSON.parse(row.metadata).provider || LOCAL_PROVIDER; return providers ? providers.includes(provider.id) : provider.kind !== 'local'; });
    const hydrated = new Map<string, MediaCard>();
    const card = (row: Record<string, any>) => { let value = hydrated.get(row.id); if (!value) { value = this.card(row, profile); hydrated.set(row.id, value); } return value; };
    // A saved title is personal state, independent of which sources populate the main Home tab.
    const watchlist = this.watchlist(profile).filter(c => (!type || c.type === type) && (watchlistScope === 'all' || allowed(c)));
    // Home resume history belongs to the profile, independently of tab discovery sources.
    const resumeRows = new Map((continueScope === 'all' ? allRows : selectedRows).map(row => [row.id, row]));
    const recent = this.db.all(`SELECT e.media_id,MAX(p.updated_at) AS updated FROM progress p JOIN episodes e ON e.id=p.episode_id WHERE p.profile_id=? AND (p.position>0 OR p.completed=1) AND NOT EXISTS
      (SELECT 1 FROM hidden_continue h WHERE h.profile_id=p.profile_id AND h.media_id=e.media_id)
      GROUP BY e.media_id ORDER BY updated DESC,e.media_id`, profile)
      .flatMap(p => {
        const row = resumeRows.get(p.media_id);
        return row ? [card(row)] : [];
      });
    const ongoing = groupContinue ? groupContinue(recent, [...resumeRows.values()]) : recent.filter(card => card.resume);
    const local = selectedRows.filter(row => { const provider = JSON.parse(row.metadata).provider; return !provider || provider.kind === 'local'; }).map(card);
    const rows: Row[] = [
      { id: 'continue', title: '이어보기', kind: 'continue', layout: 'landscape', items: continueScenes(this.db, profile, ongoing.slice(0, 30)), more: { path: '/history' } },
      { id: 'watchlist', title: '볼 목록', kind: 'watchlist', layout: 'poster', items: watchlist.slice(0, 30), more: { path: '/my-list' } },
      { id: 'recent', title: '최근 추가', kind: 'recent', layout: 'poster', items: local.slice(0, 30), more: { path: '/local' } },
    ];
    for (const [t, title] of [['anime', '애니'], ['series', '시리즈'], ['movie', '영화']] as const) {
      if (!type || type === t) rows.push({ id: t, title, kind: 'media', layout: 'poster', items: local.filter(c => c.type === t).slice(0, 30), more: { path: `/local?type=${t}` } });
    }
    for (const genre of [...new Set(local.flatMap(c => c.genres || []))].sort()) rows.push({ id: `genre:${genre}`, title: genre, kind: 'genre', layout: 'poster', items: local.filter(c => c.genres?.includes(genre)).slice(0, 30), more: { path: `/local/genre/${encodeURIComponent(genre)}` } });
    const backdrops = new Set(this.db.all("SELECT l.media_id FROM tmdb_links l JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id WHERE l.status IN ('auto','manual') AND json_extract(t.card,'$.backdrop') IS NOT NULL").map(row => row.media_id));
    return { hero: selectedRows.filter(row => JSON.parse(row.metadata).backdrop || backdrops.has(row.id)).slice(0, 5).map(card), rows: rows.filter(row => row.items.length > 0) };
  }
  page<T>(items: T[], page: number, size = 40): Page<T> { return { items: items.slice((page - 1) * size, page * size), page, hasNextPage: items.length > page * size, total: items.length }; }
  history(profile: string, page: number, grouped = this.db.settings(profile).groupHistory): Page<HistoryEntry> {
    const records = this.db.all('SELECT p.*,e.media_id FROM progress p JOIN episodes e ON e.id=p.episode_id WHERE p.profile_id=? ORDER BY p.updated_at DESC,e.season DESC,e.number DESC,p.episode_id DESC', profile);
    const visible = new Set(this.kids.filter(records.map(p => ({ id: p.media_id })), profile).map(p => p.id));
    const counts = new Map<string, number>();
    const filtered = records.filter(p => visible.has(p.media_id)).filter(p => {
      const count = counts.get(p.media_id) || 0;
      counts.set(p.media_id, count + 1);
      return !grouped || count === 0;
    });
    const paged = this.page(filtered, page);
    const titles = new Map<string, { media: MediaCard; episodes: Map<string, Episode> }>();
    const items = paged.items.map(record => {
      let title = titles.get(record.media_id);
      if (!title) {
        const listing = this.episodeListing(record.media_id, profile);
        const row = this.db.get('SELECT * FROM media WHERE id=?', record.media_id)!;
        title = { media: this.card(row, profile, listing), episodes: new Map(listing.history.map(episode => [episode.id, episode])) };
        titles.set(record.media_id, title);
      }
      return { media: title.media, episode: title.episodes.get(record.episode_id)!, watchedAt: record.updated_at, ...(grouped ? { groupedCount: counts.get(record.media_id)! } : {}) };
    });
    return { ...paged, items };
  }
  search(profile: string, query: string, metadata: MetadataCandidate[] = [], scope: 'library' | 'titles' = 'library') {
    const q = normalize(query);
    const matches = (...names: unknown[]) => names.some(name => typeof name === 'string' && normalize(name).includes(q));
    const matchesGenre = (genres: unknown) => scope === 'library' && q.length > 0 && Array.isArray(genres) && genres.some(genre => matches(genre));
    const visibility = scope === 'library' ? `WHERE COALESCE(json_extract(metadata,'$.provider.id'),'local')='local'
      OR json_extract(metadata,'$.provider.id') IN (SELECT id FROM source_entries WHERE enabled=1 AND code IS NOT NULL)` : '';
    const rows = this.db.all(`SELECT * FROM media ${visibility} ORDER BY added_at DESC,id`);
    const titleIds = new Set<string>(), genreIds = new Set<string>();
    for (const row of rows) {
      const info = JSON.parse(row.metadata);
      if (matches(row.title, info.originalTitle, ...(Array.isArray(info.altTitles) ? info.altTitles : []))) titleIds.add(row.id);
      if (matchesGenre(info.genres)) genreIds.add(row.id);
    }
    for (const t of this.db.all('SELECT media_id,title,original_title FROM media_titles')) if (matches(t.title, t.original_title)) titleIds.add(t.media_id);
    const linked = this.db.all("SELECT l.media_id,l.kind,l.tmdb_id,t.card FROM tmdb_links l LEFT JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id WHERE l.status IN ('auto','manual')");
    const identities = new Set(metadata.map(item => `${item.kind}:${item.id}`));
    for (const row of linked) {
      const info = JSON.parse(row.card || '{}');
      if (titleIds.has(row.media_id) || matches(info.title, info.originalTitle, ...(Array.isArray(info.aliases) ? info.aliases : []))) identities.add(`${row.kind}:${row.tmdb_id}`);
      if (matchesGenre(info.genres)) genreIds.add(row.media_id);
    }
    for (const row of linked) if (identities.has(`${row.kind}:${row.tmdb_id}`)) titleIds.add(row.media_id);

    // Keep the existing order of title, alias and confirmed identity matches ahead of genre-only hits.
    const titles = rows.filter(row => titleIds.has(row.id));
    const genres = rows.filter(row => genreIds.has(row.id) && !titleIds.has(row.id));
    const found = this.kids.filter([...titles, ...genres], profile);
    const groups = new Map<string, SearchGroup>();
    groups.set(LOCAL_PROVIDER.id, { provider: LOCAL_PROVIDER, items: [] });
    for (const row of found) {
      const card = this.card(row, profile);
      const group = groups.get(card.provider.id) || { provider: card.provider, items: [] };
      group.items.push(titleIds.has(row.id) ? card : { ...card, genreMatch: true });
      groups.set(card.provider.id, group);
    }
    return { query, groups: [...groups.values()] };
  }
}
