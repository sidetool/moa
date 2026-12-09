import { parseSeasonInfo, seasonIdentity, searchRelevance } from './season-info.js';
import { createHash, randomUUID } from 'node:crypto';
import { parseSeason } from '../subtitles/korean/index.js';
import type { MediaCard, TitleGroup } from '@moa/shared';
import { Catalog, type EpisodePreviewSize } from './service.js';
import { ApiFailure, normalize } from '../util.js';
import { subtitleQuery } from '../subtitles/query.js';

// Deliberately retain season, year and edition words. Similar titles are only suggestions.
export function titleIdentity(title: string, type: string, year?: number): string {
  const canonical = title.normalize('NFKC').toLowerCase()
    .replace(/(?:season|시즌)\s*(\d+)|(\d+)\s*기/gi, (_, a, b) => ` season ${Number(a || b)} `)
    .replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim();
  return JSON.stringify([canonical, type, year || null]);
}

// TV 링크는 특별편·다른 판본도 본편의 상위 작품으로 연결할 수 있다.
// 자동 묶기를 놓치더라도 본편 시즌에 잘못 편입하지 않도록 보수적으로 판단한다.
function hasTvEdition(title: string) {
  const text = title.normalize('NFKC');
  // 라틴 문자로만 된 끝 병기는 부제로 취급하지 않는다. 판본 단어 검사는 유지한다.
  const subtitles = text.replace(/[:–—-]\s*\p{Script=Latin}[\p{Script=Latin}\p{M}\d\s'’.!?&()-]*$/u, '');
  return /극장판|劇場版|특별편|스페셜|총집편|총집|재편집|더빙|자막|무삭제|\b(?:movie|ova|oad|specials?|recap|dub(?:bed)?|sub(?:bed)?|bd|blu[ -]?ray)\b/i.test(text)
    || /편(?=$|[\s\p{P}])|제\s*\d+\s*장|第\s*\d+\s*章|\bpart\s*\d+|파트\s*\d+|\d+\s*(?:부|쿨)(?=$|[\s\p{P}])/iu.test(text)
    || /[~〜～:：]|\s[-–—]\s|[-–—][^-–—]+[-–—]/u.test(subtitles);
}

export function titleGroupSeason(title: string, tmdbTitle?: string): number | undefined {
  const text = title.normalize('NFKC');
  const parsed = parseSeason(text);
  if (parsed != null) return parsed;
  const roman = text.match(/\s(II|III|IV|V|VI|VII|VIII|IX|X)(?=\s|[~〜:–—-])/i);
  if (roman) return parseSeason(`Season ${roman[1]}`);
  const number = text.trim().match(/\s([1-9]\d?)$/)?.[1];
  if (number && tmdbTitle && !tmdbTitle.normalize('NFKC').match(/\d+/g)?.some(n => Number(n) === Number(number))) return Number(number);
  return undefined;
}
interface GroupMember { id: string; provider: string; tmdb?: string; useTmdb: boolean; count?: number }

function providerRank(provider: MediaCard['provider'] | null) {
  if (provider?.lang === 'ko') return 0;
  return !provider || provider.lang === 'all' || provider.kind === 'local' ? 1 : 2;
}

export class TitleGroups {
  private mappings = new Map<string, Map<string, string>>();
  private mappingRevision = '';

  constructor(private catalog: Catalog) {
    catalog.db.db.exec(`CREATE TABLE IF NOT EXISTS title_group_overrides(profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,group_id TEXT NOT NULL,PRIMARY KEY(profile_id,media_id));`);
    // Connection-local triggers avoid persistent migrations and observe direct SQL,
    // cascades and rollback. Progress, cache timestamps and preferences do not rebuild identities.
    catalog.db.db.exec(`CREATE TEMP TABLE IF NOT EXISTS title_group_revision(value INTEGER NOT NULL);
      INSERT INTO title_group_revision SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM title_group_revision);`);
    const inputs: Record<string, string[]> = {
      media: ['id','title','type','metadata'], episodes: ['id','media_id','season'],
      withdrawn_episodes: ['episode_id'],
      tmdb_links: ['media_id','kind','tmdb_id','season','status'], tmdb_titles: ['kind','tmdb_id','card'],
      source_entries: ['id','enabled'], profiles: ['id','kids'],
      title_group_overrides: ['profile_id','media_id','group_id'],
    };
    for (const [table, columns] of Object.entries(inputs)) {
      for (const event of ['INSERT','DELETE']) catalog.db.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS group_${table}_${event}
        AFTER ${event} ON main.${table} BEGIN UPDATE title_group_revision SET value=value+1; END;`);
      catalog.db.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS group_${table}_UPDATE
        AFTER UPDATE OF ${columns.join(',')} ON main.${table}
        WHEN ${columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')}
        BEGIN UPDATE title_group_revision SET value=value+1; END;`);
    }
  }
  mapping(profile: string, beforeGroupChanges = false) {
    const db = this.catalog.db;
    // Other connections cannot run our TEMP triggers; data_version invalidates
    // conservatively for their commits. Local writes use only grouping inputs.
    const revision = `${db.get('SELECT value FROM title_group_revision')!.value}:${db.get('PRAGMA data_version')!.data_version}`;
    if (revision !== this.mappingRevision) { this.mappings.clear(); this.mappingRevision = revision; }
    const cached = this.mappings.get(profile);
    if (cached && (db.db.isTransaction === false || beforeGroupChanges)) return cached;
    const rows = db.all(`SELECT m.*,l.kind AS tmdb_kind,l.tmdb_id,l.season AS tmdb_season, t.card AS tmdb_card, (SELECT COUNT(*) FROM available_episodes e WHERE e.media_id=m.id) AS episode_count
      FROM media m LEFT JOIN tmdb_links l ON l.media_id=m.id AND l.status IN ('auto','manual')
      LEFT JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id`);
    const overrides = new Map(db.all('SELECT * FROM title_group_overrides WHERE profile_id=?',profile).map(r => [r.media_id,r.group_id]));
    const result = new Map<string,string>(), titles = new Map<string,GroupMember[]>(), buckets = new Map<string,GroupMember[]>();
    const enabled = new Set(db.all('SELECT id FROM source_entries WHERE enabled=1').map(r => r.id));
    const localSeasons = new Map<string,number[]>();
    for (const e of db.all(`SELECT DISTINCT e.media_id,e.season FROM episodes e JOIN media m ON m.id=e.media_id
      WHERE json_extract(m.metadata,'$.provider.id') IS NULL OR json_extract(m.metadata,'$.provider.id')='local'
      ORDER BY e.media_id,e.season`)) {
      const seasons = localSeasons.get(e.media_id) || []; seasons.push(e.season); localSeasons.set(e.media_id,seasons);
    }
    for (const r of this.catalog.kids.filter(rows, profile)) {
      const meta = JSON.parse(r.metadata), provider = meta.provider?.id || 'local';
      if (provider !== 'local' && !enabled.has(provider)) continue;
      let title = r.title, localMultiple = false;
      if (provider === 'local' && r.type !== 'movie' && !/(?:season|시즌)\s*\d+|\d+\s*기/i.test(title)) {
        const seasons = localSeasons.get(r.id) || [];
        localMultiple = seasons.length !== 1;
        title += seasons.length === 1 ? ` season ${seasons[0]}` : ` local seasons ${seasons.join(',') || 'unknown'}`;
      }
      const excluded = meta.live || /(?:\.{3}|…)\s*$/.test(r.title);
      const info = r.tmdb_card ? JSON.parse(r.tmdb_card) : undefined;
      const parsed = parseSeasonInfo(title, { season: r.tmdb_season ?? titleGroupSeason(r.title, info?.title), seasons: Object.keys(info?.seasons || {}).map(Number), kind: r.tmdb_kind });
      const edition = seasonIdentity(parsed);
      const identity = excluded ? r.id : JSON.stringify([titleIdentity(parsed.identityTitle, r.type, meta.year), edition]);
      const tmdb = !excluded && r.tmdb_id != null ? r.tmdb_kind === 'movie' ? JSON.stringify(['movie',r.tmdb_id,parsed.part ?? null,parsed.half ?? null])
        : r.tmdb_kind === 'tv' ? JSON.stringify(['tv',r.tmdb_id,edition]) : undefined : undefined;
      const special = ['movie','ova','special'].includes(parsed.seasonInfo?.kind || '');
      const member: GroupMember = { id:r.id, provider, tmdb, count: r.episode_count || meta.episodeCount || undefined,
        useTmdb:Boolean(tmdb) && (r.tmdb_kind === 'movie' || !localMultiple && !special && !hasTvEdition(parsed.identityTitle)) };
      const bucket = titles.get(identity) || []; bucket.push(member); titles.set(identity,bucket);
    }
    const fallback = new Map<string,string>();
    for (const [identity,bucket] of titles) {
      const linked = new Set(bucket.flatMap(r => r.tmdb ? [r.tmdb] : []));
      const partitions = new Map<string,GroupMember[]>();
      for (const r of bucket) {
        // 기존 제목 묶음을 나누는 유일한 사유는 확인된 TMDB 정체성 충돌이다.
        const key = linked.size > 1 ? JSON.stringify([identity,r.tmdb || null]) : identity;
        const members = partitions.get(key) || []; members.push(r); partitions.set(key,members);
      }
      for (const [key,members] of partitions) {
        const titleKey = `auto:${createHash('sha256').update(key).digest('hex')}`;
        for (const r of members) fallback.set(r.id,titleKey);
        const tmdb = members.find(r => r.tmdb)?.tmdb;
        // 제목 묶음 전체가 함께 이동해야 판본 표시 차이로 기존 묶음이 깨지지 않는다.
        if (!tmdb || members.some(r => r.tmdb && !r.useTmdb)) continue;
        const candidates = buckets.get(tmdb) || []; candidates.push(...members); buckets.set(tmdb,candidates);
      }
    }
    for (const [tmdb,bucket] of buckets) {
      const key = `auto:${createHash('sha256').update(`tmdb:${tmdb}`).digest('hex')}`;
      for (const r of bucket) fallback.set(r.id,key);
    }
    // Counts are source observations, never TMDB totals. Unknown counts must not bridge
    // conflicting observed cuts (e.g. 12-episode cour versus 22-episode full season).
    const counts = new Map<string,Set<number>>();
    const members = [...titles.values()].flat();
    for (const r of members) {
      const key = fallback.get(r.id)!;
      const set = counts.get(key) || new Set<number>(); if (r.count) set.add(r.count); counts.set(key,set);
    }
    for (const r of members) {
      const key = fallback.get(r.id)!;
      const conflict = counts.get(key)!.size > 1;
      const count = r.count || 'unknown';
      result.set(r.id, overrides.get(r.id) || (conflict ? `${key}:episodes:${count}` : key));
    }
    // Never publish a snapshot read within a transaction that may roll back.
    // Older Node 22 builds lack isTransaction; conservatively skip caching there.
    if (db.db.isTransaction === false) {
      if (this.mappings.size >= 16) this.mappings.delete(this.mappings.keys().next().value!);
      this.mappings.set(profile, result);
    }
    return result;
  }
  group(id: string, profile: string): TitleGroup {
    const map = this.mapping(profile), key = map.get(id);
    if (!key) throw new ApiFailure(404,'media-not-found');
    return { id:key, manual:key.startsWith('manual:'), members:this.catalog.cardsById([...map].filter(([,g]) => g === key).map(([mid]) => mid), profile) };
  }
  relatedEpisodes(episodeId: string, profile: string) {
    const episode = this.catalog.db.get('SELECT media_id FROM episodes WHERE id=?', episodeId);
    if (!episode) throw new ApiFailure(404, 'episode-not-found');
    const mapping = this.mapping(profile), group = mapping.get(episode.media_id);
    const mediaIds = group ? [...mapping].filter(([, key]) => key === group).map(([id]) => id) : [episode.media_id as string];
    if (mediaIds.length === 1) return { episodeIds: [episodeId], mediaIds };
    const rows = this.catalog.db.all(`SELECT e.*,m.title AS original_title FROM episodes e JOIN media m ON m.id=e.media_id
      WHERE e.media_id IN (${mediaIds.map(() => '?').join(',')})`, ...mediaIds);
    const identity = (row: Record<string, any>) => { try { return subtitleQuery(this.catalog.db, row); } catch { return undefined; } };
    const current = identity(rows.find(row => row.id === episodeId)!);
    const episodeIds = rows.filter(row => {
      if (row.id === episodeId) return true;
      if (row.media_id === episode.media_id) return false;
      const query = identity(row);
      return current && query && !current.warnings.length && !query.warnings.length && query.season === current.season && query.episode === current.episode;
    }).map(row => row.id as string);
    return { episodeIds, mediaIds };
  }
  savedIds(profile: string): string[] {
    return this.catalog.db.all('SELECT media_id FROM watchlist WHERE profile_id=? ORDER BY added_at DESC,media_id', profile).map(row => row.media_id);
  }
  latestWatchedMembers(profile: string, mapping: Map<string, string>, selected: ReadonlySet<string>) {
    const watched = new Map<string, string>();
    if (!selected.size) return watched;
    for (const row of this.catalog.db.all(`SELECT e.media_id,MAX(p.updated_at) AS updated
      FROM progress p JOIN episodes e ON e.id=p.episode_id
      WHERE p.profile_id=? AND (p.position>0 OR p.completed=1)
      GROUP BY e.media_id ORDER BY updated DESC,e.media_id`, profile)) {
      const group = mapping.get(row.media_id);
      if (group && selected.has(group) && !watched.has(group)) watched.set(group, row.media_id);
    }
    return watched;
  }
  // Resolve the same saved representative and watched edition as saved(), without
  // hydrating cards or reading every episode for a refresh-status poll.
  savedEditions(profile: string) {
    const mapping = this.mapping(profile);
    const representatives = new Map<string, { id: string; rank: number }>();
    const rows = this.catalog.db.all(`SELECT m.id,json_extract(m.metadata,'$.provider') AS provider
      FROM watchlist w JOIN media m ON m.id=w.media_id WHERE w.profile_id=? ORDER BY w.added_at DESC,m.id`, profile);
    for (const row of rows) {
      const group = mapping.get(row.id);
      if (!group) continue;
      const rank = providerRank(JSON.parse(row.provider ?? 'null'));
      const current = representatives.get(group);
      if (!current || rank < current.rank) representatives.set(group, { id: row.id, rank });
    }
    const watched = this.latestWatchedMembers(profile, mapping, new Set(representatives.keys()));
    return [...representatives].map(([group, saved]) => ({ group, saved: saved.id, watched: watched.get(group) }));
  }
  saved(profile: string, ids = this.savedIds(profile), previewSize: EpisodePreviewSize = 12) {
    return this.resolveMapped(ids, profile, this.mapping(profile), { withHistory: true, previewSize })
      .map(card => ({ ...card, watchlistMediaId: card.id }));
  }
  savedMembers(profile: string, detailId: string, savedEdition: string) {
    // This read precedes the watchlist write. The transaction has made no grouping
    // changes, and mapping() checks the revision and other connections' data_version.
    const mapping = this.mapping(profile, true), group = mapping.get(detailId);
    if (!group || mapping.get(savedEdition) !== group) return undefined;
    return this.savedIds(profile).filter(id => mapping.get(id) === group);
  }
  resolve(ids: string[], profile: string, query?: string): MediaCard[] {
    return this.resolveMapped(ids,profile,this.mapping(profile), { query });
  }
  private resolveMapped(ids:string[],profile:string,map:Map<string,string>, {
    query, withHistory = query !== undefined, previewSize = 12,
  }: { query?: string; withHistory?: boolean; previewSize?: EpisodePreviewSize } = {}):MediaCard[]{
    const selected = [...new Set(ids)].filter(id => map.has(id));
    const watched = withHistory ? this.latestWatchedMembers(profile, map, new Set(selected.map(id => map.get(id)!))) : undefined;
    const hydrated = new Map(this.catalog.cardsById([...new Set([...selected, ...(watched?.values() ?? [])])], profile, { previewSize }).map(card => [card.id, card]));
    const groups = new Map<string,MediaCard[]>();
    for (const id of selected) {
      const key = map.get(id)!, card = hydrated.get(id);
      if (!card) continue;
      const cards = groups.get(key) ?? [];
      cards.push(card);
      groups.set(key, cards);
    }
    return [...groups].map(([groupId, cards]) => {
      const representative = cards.reduce((best, card) => providerRank(card.provider) < providerRank(best.provider) ? card : best);
      const watchedId = watched?.get(groupId);
      const latest = watchedId ? hydrated.get(watchedId) : undefined;
      return { ...representative, groupId, groupMemberIds: cards.map(card => card.id),
        ...(latest ? { resume: latest.resume, progress: latest.progress, resumeMediaId: latest.id, episodePreview: latest.episodePreview } : {}),
        langs: [...new Set(cards.flatMap(c => c.provider.lang ? [c.provider.lang] : []))].sort(),
        ...(query?.trim() ? { relevance: Math.max(...cards.map(c => searchRelevance(c,query))) } : {}),
        sourceCount: new Set(cards.map(c => c.provider.id)).size };
    });
  }
  continueWatching(recent: MediaCard[], candidates: Record<string, any>[], profile: string): MediaCard[] {
    if (!recent.length) return [];
    const mapping = this.mapping(profile), members = new Map<string, Record<string, any>[]>(), seen = new Set<string>();
    for (const row of candidates) {
      const key = mapping.get(row.id) ?? row.id;
      const group = members.get(key) ?? []; group.push(row); members.set(key, group);
    }
    const needed = new Set(recent.filter(card => card.resume).map(card => mapping.get(card.id) ?? card.id));
    const ids = [...needed].flatMap(key => members.get(key)!.map(row => row.id));
    const hydrated = new Map(this.catalog.cardsById(ids, profile, { previewSize: 1 }).map(card => [card.id, card]));
    return recent.flatMap(card => {
      const key = mapping.get(card.id) ?? card.id;
      if (seen.has(key)) return [];
      seen.add(key);
      if (!card.resume) return [];
      const group = members.get(key)!.map(row => hydrated.get(row.id)!);
      const rank = (item: MediaCard) => item.provider.lang === 'ko' ? 0 : item.provider.lang === 'all' || item.provider.kind === 'local' ? 1 : 2;
      const representative = group.reduce((best, item) => rank(item) < rank(best) ? item : best);
      return [{ ...representative, groupId: mapping.get(card.id), resumeMediaId: card.id, resume: card.resume, progress: card.progress, episodePreview: hydrated.get(card.id)?.episodePreview,
        sourceCount: new Set(group.map(item => item.provider.id)).size,
        langs: [...new Set(group.flatMap(item => item.provider.lang ? [item.provider.lang] : []))].sort() }];
    });
  }

  /** Equal first-page contribution: 20 points for rank 1 down to 1 for rank 20.
   * Existing identity/season/edition rules and profile overrides decide equivalence. */
  popular(lists:{sourceId:string;ids:string[]}[],profile:string):MediaCard[]{
    const map=this.mapping(profile), scores=new Map<string,{points:number;sources:number;best:number;ids:Set<string>}>();
    const ids = [...new Set(lists.flatMap(list => list.ids))];
    const metadata = new Map(this.catalog.db.all('SELECT id,metadata FROM media WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
      .map(row => [row.id, JSON.parse(row.metadata)]));
    const providers=new Set<string>();
    for(const list of [...lists].sort((a,b)=>a.sourceId.localeCompare(b.sourceId))){
      if(providers.has(list.sourceId))continue;providers.add(list.sourceId);
      const seen=new Set<string>();
      for(const [i,id] of list.ids.slice(0,20).entries()){
        const key=map.get(id);if(!key||seen.has(key))continue;
        const meta=metadata.get(id);
        if(meta.live||meta.provider?.id!==list.sourceId)continue;
        seen.add(key);
        const score=scores.get(key)??{points:0,sources:0,best:Infinity,ids:new Set<string>()};
        score.points+=20-i;score.sources++;score.best=Math.min(score.best,i+1);score.ids.add(id);scores.set(key,score);
      }
    }
    const ranked=[...scores].sort(([ka,a],[kb,b])=>b.points-a.points||b.sources-a.sources||a.best-b.best||ka.localeCompare(kb));
    return this.resolveMapped(ranked.slice(0,10).flatMap(([, score]) => [...score.ids]), profile, map);
  }
  change(id: string, profile: string, action: string, otherId?: string) {
    const group = this.group(id,profile), db = this.catalog.db;
    db.transaction(() => {
      if (action === 'reset') db.run('DELETE FROM title_group_overrides WHERE profile_id=? AND media_id=?',profile,id);
      else if (action === 'separate') db.run('INSERT OR REPLACE INTO title_group_overrides VALUES(?,?,?)',profile,id,`manual:${randomUUID()}`);
      else {
        if (!otherId || otherId === id) throw new ApiFailure(400,'invalid-group-target');
        const other = this.group(otherId,profile), key = `manual:${randomUUID()}`;
        for (const m of [...group.members,...other.members]) db.run('INSERT OR REPLACE INTO title_group_overrides VALUES(?,?,?)',profile,m.id,key);
      }
    });
    return this.group(id,profile);
  }
  candidates(q: string, profile: string) {
    if (!normalize(q)) return [];
    const map = this.mapping(profile);
    return this.catalog.search(profile, q, [], 'titles').groups.flatMap(group => group.items).filter(card => map.has(card.id)).slice(0,40);
  }
}
