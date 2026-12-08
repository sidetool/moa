import type { Episode, EpisodeProgress, MediaCard, MediaDetail, MetadataCandidate, SearchGroup, HomeResponse, HistoryEntry, MediaType, Page, ProviderRef, Row } from '@moa/shared';
import { parseSeason } from '../subtitles/korean/index.js';
import { DetailPolicy } from './detail-policy.js';
import { KidsPolicy } from '../profiles/kids.js';
import { Store } from '../db.js';
import { ApiFailure, normalize } from '../util.js';
import { continueScenes } from '../profiles/resume-scenes.js';
import { continueTarget, playTarget, playTargetFromResume, summary } from '../profiles/progress.js';
import { videoStream, type Probe } from '../playback/probe.js';
import { overlayCard, overlayDetail } from '../metadata/tmdb.js';

export const LOCAL_PROVIDER: ProviderRef = { id: 'local', name: '로컬 라이브러리', kind: 'local' };
export function episodeProgress(row: Record<string, any>): EpisodeProgress {
  return { position: row.position, duration: row.duration, completed: Boolean(row.completed), updatedAt: row.updated_at };
}
type Listing = { available: Episode[]; history: Episode[] };
export type EpisodePreviewSize = 1 | 12;
type CardOptions = { listings?: Map<string, Listing>; previewSize?: EpisodePreviewSize };
const emptyListing = (): Listing => ({ available: [], history: [] });

function episodePreview(episodes: Episode[], target: MediaDetail['playTarget'], size: EpisodePreviewSize) {
  if (!target) return undefined;
  const index = episodes.findIndex(e => e.id === target.episodeId);
  const season = episodes[index].season;
  // The window ends at a season boundary even when the target is its first or last episode.
  const first = Math.max(0, index - (size - 1));
  const window = episodes.slice(first, index + size).filter(e => e.season === season);
  const center = window.findIndex(e => e.id === target.episodeId);
  const start = Math.max(0, Math.min(center - Math.floor((size - 1) / 2), window.length - size));
  const previewEpisodes = window.slice(start, start + size).map(({ id, mediaId, season, number, title, duration, thumb, progress, name }) =>
    ({ id, mediaId, season, number, title, duration, thumb, progress, name }));
  return { season, episodes: previewEpisodes, playTarget: target };
}

export class Catalog {
  /** Set when TMDB is configured; detail responses then report the link state. */
  metadata = false;
  removingSources?: ReadonlySet<string>;
  kids: KidsPolicy;
  readonly details: DetailPolicy;
  constructor(public db: Store) {
    this.kids = new KidsPolicy(db);
    this.details = new DetailPolicy(db);
  }
  private detailSourceErrors(ids: string[]) {
    const blocked = new Map<string, 'source-removing' | 'source-unavailable'>();
    if (!ids.length || !this.db.get("SELECT 1 FROM sqlite_master WHERE name='source_media'")) return blocked;
    const rows = this.db.all(`SELECT sm.media_id, sm.source_id, se.enabled AND se.code != '' AS installed_enabled
      FROM source_media sm LEFT JOIN source_entries se ON se.id=sm.source_id
      WHERE sm.media_id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
    for (const row of rows) {
      if (this.removingSources?.has(row.source_id)) blocked.set(row.media_id, 'source-removing');
      else if (!row.installed_enabled) blocked.set(row.media_id, 'source-unavailable');
    }
    return blocked;
  }
  assertDetailAvailable(id: string) {
    const error = this.detailSourceErrors([id]).get(id);
    if (error) throw new ApiFailure(error === 'source-removing' ? 409 : 404, error);
  }
  preferredEditions(items: { kind: string; id: number }[], profile: string) {
    const editions = new Map<string, string>();
    if (!items.length) return editions;
    const rows = this.db.all(`SELECT m.id,l.kind,l.tmdb_id FROM tmdb_links l JOIN media m ON m.id=l.media_id
      WHERE l.status IN ('auto','manual') AND (l.kind,l.tmdb_id) IN
        (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))
      ORDER BY EXISTS(SELECT 1 FROM available_episodes e WHERE e.media_id=m.id) DESC, m.added_at DESC, m.id`,
      JSON.stringify(items.map(item => [item.kind, item.id])));
    const allowed = this.kids.filter(rows, profile);
    const blocked = this.detailSourceErrors(allowed.map(row => row.id));
    for (const row of allowed) {
      const key = `${row.kind}:${row.tmdb_id}`;
      if (!blocked.has(row.id) && !editions.has(key)) editions.set(key, row.id);
    }
    return editions;
  }
  private episodeListings(ids: string[], profile: string) {
    const listings = new Map<string, Listing>();
    const rows = this.db.all(`SELECT e.*,p.position,p.duration AS progress_duration,p.completed,p.updated_at,w.episode_id AS withdrawn
      FROM episodes e LEFT JOIN progress p ON p.episode_id=e.id AND p.profile_id=?
      LEFT JOIN withdrawn_episodes w ON w.episode_id=e.id
      WHERE e.media_id IN (SELECT value FROM json_each(?)) ORDER BY e.media_id,e.season,e.number,e.id`, profile, JSON.stringify(ids));
    for (const e of rows) {
      const p = e.updated_at !== null ? { ...e, duration: e.progress_duration } : undefined;
      const episode: Episode = { id: e.id, mediaId: e.media_id, season: e.season, number: e.number, title: e.title, duration: e.duration, ...(e.thumb ? { thumb: e.thumb } : {}), ...(p ? { progress: episodeProgress(p) } : {}) };
      const listing = listings.get(e.media_id) ?? emptyListing();
      listings.set(e.media_id, listing);
      if (!e.withdrawn) listing.available.push(episode);
      if (episode.progress) listing.history.push(episode);
    }
    return listings;
  }
  private episodeListing(id: string, profile: string) {
    return this.episodeListings([id], profile).get(id) ?? emptyListing();
  }
  episodes(id: string, profile: string) { return this.episodeListing(id, profile).available; }
  cardsById(ids: string[], profile: string, options: CardOptions = {}): MediaCard[] {
    // Library/search requests can cover thousands of titles. Release full episode lists between batches.
    if (ids.length > 64) {
      const cards: MediaCard[] = [];
      for (let offset = 0; offset < ids.length; offset += 64) cards.push(...this.cardsById(ids.slice(offset, offset + 64), profile, options));
      return cards;
    }
    if (!ids.length) return [];
    const selected = JSON.stringify([...new Set(ids)]);
    const sources = this.db.get("SELECT 1 FROM sqlite_master WHERE name='source_media'");
    const rows = this.kids.filter(this.db.all(`SELECT m.*,l.kind,l.tmdb_id,l.season,t.card,
      w.media_id IS NOT NULL AS saved,
      (SELECT json_group_object(season,title) FROM media_titles WHERE media_id=m.id AND original_title=m.title) AS titles
      ${sources ? `,json_extract(p.entry,'$.lang') AS provider_lang,json_extract(se.entry,'$.lang') AS source_lang,
        sm.source_id,se.enabled AND se.code!='' AS source_enabled,p.enabled AND p.code!='' AS provider_enabled` : ''}
      FROM media m LEFT JOIN watchlist w ON w.media_id=m.id AND w.profile_id=?
      LEFT JOIN tmdb_links l ON l.media_id=m.id AND l.status IN ('auto','manual')
      LEFT JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id
      ${sources ? `LEFT JOIN source_media sm ON sm.media_id=m.id LEFT JOIN source_entries se ON se.id=sm.source_id
        LEFT JOIN source_entries p ON p.id=json_extract(m.metadata,'$.provider.id')` : ''}
      WHERE m.id IN (SELECT value FROM json_each(?))`, profile, selected), profile);
    const listings = options.listings ?? this.episodeListings(rows.map(row => row.id), profile);
    const seasons = new Map<string, [number, number]>();
    // A resume thumbnail may come from cached TMDB metadata. Load only seasons with partial progress.
    for (const row of rows) {
      if (!row.card || row.kind !== 'tv') continue;
      const local = (JSON.parse(row.metadata).provider?.kind ?? 'local') === 'local';
      for (const episode of listings.get(row.id)?.history ?? []) {
        if (episode.progress!.completed || !episode.progress!.position || episode.thumb) continue;
        const season = (!local && row.season != null) ? row.season : episode.season;
        seasons.set(`${row.tmdb_id}:${season}`, [row.tmdb_id, season]);
      }
    }
    const cachedSeasons = new Map<string, string>();
    if (seasons.size) {
      for (const row of this.db.all(`SELECT s.* FROM json_each(?) k JOIN tmdb_seasons s
        ON s.tmdb_id=json_extract(k.value,'$[0]') AND s.season=json_extract(k.value,'$[1]')`, JSON.stringify([...seasons.values()])))
        cachedSeasons.set(`${row.tmdb_id}:${row.season}`, row.payload);
    }
    const cards = new Map(rows.map(row => [row.id, this.card(row, profile, listings.get(row.id) ?? emptyListing(), cachedSeasons, options.previewSize)]));
    return ids.flatMap(id => cards.has(id) ? [cards.get(id)!] : []);
  }
  card(row: Record<string, any>, profile: string, listing?: Listing, cachedSeasons?: Map<string,string>, previewSize: EpisodePreviewSize = 12): MediaCard {
    if (!listing) {
      const card = this.cardsById([row.id], profile, { previewSize })[0];
      if (!card) throw new ApiFailure(404, 'media-not-found');
      return card;
    }
    const { poster, backdrop, year, genres, provider, live } = JSON.parse(row.metadata);
    const episodes = listing.available;
    const continued = continueTarget(episodes, row.type === 'movie', listing.history);
    const resume = live ? null : continued;
    const current = resume && episodes.find(e => e.id === resume.episodeId);
    const titles = cachedSeasons ? JSON.parse(row.titles) : {};
    const titleSeason = parseSeason(row.title) ?? Math.max(...Object.keys(titles).map(Number));
    const local = !provider || provider.kind === 'local';
    const sourceVisible = (!row.source_id || row.source_enabled) && (local || row.provider_enabled) && !this.removingSources?.has(row.source_id ?? provider?.id);
    const preview = cachedSeasons && sourceVisible
      ? episodePreview(episodes, playTargetFromResume(episodes, continued), previewSize) : undefined;
    return overlayCard(this.db, { id: row.id, title: cachedSeasons ? titles[titleSeason] || row.title : this.db.displayTitle(row.id, row.title), type: row.type, provider: provider || LOCAL_PROVIDER, ...(live ? { badge: "LIVE" } : {}), addedAt: row.added_at,
      ...(poster ? { poster } : {}), ...(backdrop ? { backdrop } : {}), ...(year ? { year } : {}), ...(genres?.length ? { genres } : {}),
      ...(row.type !== 'movie' ? { episodeCount: episodes.length } : {}),
      inWatchlist: cachedSeasons ? Boolean(row.saved) : Boolean(this.db.get('SELECT 1 FROM watchlist WHERE profile_id=? AND media_id=?', profile, row.id)),
      ...(preview ? { episodePreview: preview } : {}),
      ...(resume ? { resume } : {}),
      ...(current?.progress && !current.progress.completed && current.progress.position > 0
        ? { progress: summary(current, current.progress, row.type === 'movie') } : {}),
    }, local, episodes, cachedSeasons ? { link: row.card ? row : undefined, original: row.title,
      lang: row.provider_lang, sourceLang: row.source_lang, seasons: cachedSeasons } : undefined);
  }
  cards(profile: string, type?: MediaType): MediaCard[] {
    return this.cardsById(this.db.all(`SELECT id FROM media ${type ? 'WHERE type=?' : ''} ORDER BY added_at DESC,id`, ...(type ? [type] : [])).map(m => m.id), profile);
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
  watchlist(profile: string, previewSize: EpisodePreviewSize = 12): MediaCard[] {
    return this.cardsById(this.db.all('SELECT media_id FROM watchlist WHERE profile_id=? ORDER BY added_at DESC', profile).map(m => m.media_id), profile, { previewSize });
  }
  home(profile: string, type?: MediaType, providers?: string[], continueScope: 'tab' | 'all' = 'tab', watchlistScope: 'tab' | 'all' = 'tab', groupContinue?: (recent: MediaCard[], candidates: Record<string, any>[]) => MediaCard[]): HomeResponse {
    const allowed = (c: MediaCard) => providers ? providers.includes(c.provider.id) : c.provider.kind !== "local";
    const allRows = this.kids.filter(this.db.all(`SELECT * FROM media ${type ? 'WHERE type=?' : ''} ORDER BY added_at DESC,id`, ...(type ? [type] : [])), profile);
    const selectedRows = allRows.filter(row => { const provider = JSON.parse(row.metadata).provider || LOCAL_PROVIDER; return providers ? providers.includes(provider.id) : provider.kind !== 'local'; });
    // A saved title is personal state, independent of which sources populate the main Home tab.
    const watchlist = this.watchlist(profile, 1).filter(c => (!type || c.type === type) && (watchlistScope === 'all' || allowed(c)));
    // Home resume history belongs to the profile, independently of tab discovery sources.
    const resumeRows = new Map((continueScope === 'all' ? allRows : selectedRows).map(row => [row.id, row]));
    const recentIds = this.db.all(`SELECT e.media_id,MAX(p.updated_at) AS updated FROM progress p JOIN episodes e ON e.id=p.episode_id WHERE p.profile_id=? AND (p.position>0 OR p.completed=1) AND NOT EXISTS
      (SELECT 1 FROM hidden_continue h WHERE h.profile_id=p.profile_id AND h.media_id=e.media_id)
      GROUP BY e.media_id ORDER BY updated DESC,e.media_id`, profile)
      .map(p => p.media_id as string).filter(id => resumeRows.has(id));
    const localIds = selectedRows.filter(row => { const provider = JSON.parse(row.metadata).provider; return !provider || provider.kind === 'local'; }).map(row => row.id);
    const backdrops = new Set(this.db.all("SELECT l.media_id FROM tmdb_links l JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id WHERE l.status IN ('auto','manual') AND json_extract(t.card,'$.backdrop') IS NOT NULL").map(row => row.media_id));
    const heroIds = selectedRows.filter(row => JSON.parse(row.metadata).backdrop || backdrops.has(row.id)).slice(0, 5).map(row => row.id);
    const hydrated = new Map(this.cardsById([...new Set([...recentIds, ...localIds, ...heroIds])], profile, { previewSize: 1 }).map(card => [card.id, card]));
    const select = (ids: string[]) => ids.map(id => hydrated.get(id)!);
    const recent = select(recentIds);
    const ongoing = groupContinue ? groupContinue(recent, [...resumeRows.values()]) : recent.filter(card => card.resume);
    const local = select(localIds);
    const rows: Row[] = [
      { id: 'continue', title: '이어보기', kind: 'continue', layout: 'landscape', items: continueScenes(this.db, profile, ongoing.slice(0, 30)), more: { path: '/history' } },
      { id: 'watchlist', title: '볼 목록', kind: 'watchlist', layout: 'poster', items: watchlist.slice(0, 30), more: { path: '/my-list' } },
      { id: 'recent', title: '최근 추가', kind: 'recent', layout: 'poster', items: local.slice(0, 30), more: { path: '/local' } },
    ];
    for (const [t, title] of [['anime', '애니'], ['series', '시리즈'], ['movie', '영화']] as const) {
      if (!type || type === t) rows.push({ id: t, title, kind: 'media', layout: 'poster', items: local.filter(c => c.type === t).slice(0, 30), more: { path: `/local?type=${t}` } });
    }
    for (const genre of [...new Set(local.flatMap(c => c.genres || []))].sort()) rows.push({ id: `genre:${genre}`, title: genre, kind: 'genre', layout: 'poster', items: local.filter(c => c.genres?.includes(genre)).slice(0, 30), more: { path: `/local/genre/${encodeURIComponent(genre)}` } });
    return { hero: select(heroIds), rows: rows.filter(row => row.items.length > 0) };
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
    const ids = [...new Set<string>(paged.items.map(record => record.media_id))];
    const listings = this.episodeListings(ids, profile);
    const cards = new Map(this.cardsById(ids, profile, { listings }).map(card => [card.id, card]));
    const episodes = new Map([...listings.values()].flatMap(listing => listing.history.map(ep => [ep.id, ep] as const)));
    const items = paged.items.map(record => {
      return { media: cards.get(record.media_id)!, episode: episodes.get(record.episode_id)!, watchedAt: record.updated_at, ...(grouped ? { groupedCount: counts.get(record.media_id)! } : {}) };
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
    const found = this.cardsById([...titles, ...genres].map(row => row.id), profile);
    const groups = new Map<string, SearchGroup>();
    groups.set(LOCAL_PROVIDER.id, { provider: LOCAL_PROVIDER, items: [] });
    for (const card of found) {
      const group = groups.get(card.provider.id) || { provider: card.provider, items: [] };
      group.items.push(titleIds.has(card.id) ? card : { ...card, genreMatch: true });
      groups.set(card.provider.id, group);
    }
    return { query, groups: [...groups.values()] };
  }
}
