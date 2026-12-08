import type { MetadataCandidate, MetadataKind, RecommendationItem, RecommendationsResponse } from '@moa/shared';
import type { Catalog } from '../catalog/service.js';
import { Store } from '../db.js';
import { kidsAllowed } from './kids.js';
import { ApiFailure } from '../util.js';
import { WatchlistReader } from './watchlist.js';
import { HistoryReader } from './history.js';
import { AniListRecommendations } from './anilist-recommendations.js';
import { cachedTitleCards, titleFreshMs, type Tmdb } from '../metadata/tmdb.js';

const REFRESH_WAIT_MS = 30_000;
const REFRESH_RETRY_MS = 3600_000;
const keyOf = (kind: string, id: number) => `${kind}:${id}`;
const valid = (item: MetadataCandidate) => item && ['tv', 'movie'].includes(item.kind) && Number.isSafeInteger(item.id) && item.id > 0 && typeof item.title === 'string' && item.title.trim().length > 0;
export class Recommendations {
  private warming = new Map<string, number>();
  private attempted = new Map<string, number>();
  private history: HistoryReader;
  private watchlist: WatchlistReader;
  private anime?:Pick<AniListRecommendations,'lookup'|'refreshing'|'close'>;
  close(){this.anime?.close();}
  private db: Store;
  constructor(private catalog: Catalog, private tmdb: Pick<Tmdb, 'enabled' | 'titleRefreshing' | 'warmRecommendationTitle'> & Partial<Pick<Tmdb,'search'>>, private clock = Date.now, anime?:Pick<AniListRecommendations,'lookup'|'refreshing'|'close'>) {
    const db = this.db = catalog.db;
    this.anime=anime??(tmdb.search?new AniListRecommendations(q=>tmdb.search!(q)):undefined);
    this.history=new HistoryReader(db); this.watchlist=new WatchlistReader(db);
    db.db.exec(`CREATE TABLE IF NOT EXISTS recommendation_feedback(profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,external_key TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(profile_id,external_key));`);
  }
  dismiss(profile: string, key: string, remove = false) {
    if (!/^(tv|movie):[1-9]\d{0,14}$/.test(key)) throw new ApiFailure(400, 'invalid-recommendation');
    if (remove) this.db.run('DELETE FROM recommendation_feedback WHERE profile_id=? AND external_key=?', profile, key);
    else this.db.run('INSERT OR IGNORE INTO recommendation_feedback VALUES(?,?,?)', profile, key, this.clock());
  }
  reset(profile: string) { this.db.run('DELETE FROM recommendation_feedback WHERE profile_id=?', profile); }
  get(profile: string): RecommendationsResponse {
    if (this.db.settings(profile).recommendationsEnabled === false) return { items: [], status: 'disabled' };
    if (!this.tmdb.enabled) return { items: [], status: 'unconfigured' };
    const unique = (rows: Record<string, any>[]) => {
      const seen = new Set<string>();
      return rows.filter(row => {
        const key=keyOf(row.kind,row.tmdb_id);
        if(seen.has(key)) return false;
        seen.add(key); return true;
      });
    };
    const history = unique(this.history.recent(profile,new Date(this.clock()-90*86400_000).toISOString()));
    const saved = unique(this.watchlist.recent(profile));
    const evidence = new Map<string, { id: string; title: string; kind: MetadataKind; tmdb_id: number; weight: number; reason: string }>();
    for(const [index,row] of history.entries()) {
      evidence.set(keyOf(row.kind,row.tmdb_id), {id:row.id,title:row.title,kind:row.kind,tmdb_id:row.tmdb_id, weight:(row.completed?1.25:1)/(1+index*0.15), reason:`${row.title} 시청 기록을 바탕으로 추천`});
    }
    for(const [index,row] of saved.entries()) {
      const key=keyOf(row.kind,row.tmdb_id), previous=evidence.get(key), weight=0.8/(1+index*0.15);
      // Saving expresses interest, not necessarily approval. Aliases never add votes; overlap gives only a small boost.
      evidence.set(key, {id:row.id,title:row.title,kind:row.kind,tmdb_id:row.tmdb_id,
        weight:previous?Math.max(previous.weight,weight)+Math.min(previous.weight,weight)*0.2:weight,
        reason:previous?`${row.title} 시청 기록과 내 목록을 바탕으로 추천`:`내 목록의 ${row.title} 기반 추천`});
    }
    const selected = [...evidence.values()].sort((a,b)=>b.weight-a.weight||keyOf(a.kind,a.tmdb_id).localeCompare(keyOf(b.kind,b.tmdb_id))).slice(0,20);
    if (!selected.length) return { items: [], status: 'insufficient-history' };
    // A small background warmup never blocks the Home response. No independent recommendation cache:
    // changes to history, watchlist, links, dismissals and kids policy apply on the next request.
    const seedRows = this.db.all<{media_id:string; season:number | null; card:string; detail:string; fetched_at:number}>(`SELECT l.media_id,l.season,t.card,t.detail,t.fetched_at FROM tmdb_links l
      JOIN tmdb_titles t ON t.kind=l.kind AND t.tmdb_id=l.tmdb_id
      WHERE l.media_id IN (SELECT value FROM json_each(?))`, JSON.stringify(selected.map(seed => seed.id)));
    const seedCache = new Map(seedRows.map(row => [row.media_id, {...row, card:JSON.parse(row.card)}]));
    const now = this.clock(), freshSince = now - titleFreshMs(this.db);
    let refreshing = false;
    for (const s of selected) {
      const cached = seedCache.get(s.id);
      const title = cached?.card.title;
      if (typeof title === 'string' && /[가-힣]/.test(title)) {
        s.reason = s.reason.replace(s.title, () => title);
        s.title = title;
      }
      if (cached && cached.fetched_at > freshSince) continue;
      const key = keyOf(s.kind, s.tmdb_id);
      const deadline = this.warming.get(key);
      if (deadline !== undefined) {
        refreshing ||= now < deadline;
        continue;
      }
      // A detail request may already be filling this title during our retry interval.
      if (this.tmdb.titleRefreshing(s.kind, s.tmdb_id)) {
        refreshing = true;
        continue;
      }
      if ((this.attempted.get(key) ?? -Infinity) + REFRESH_RETRY_MS > now) continue;
      if (this.warming.size >= 2) {
        // This seed can take the next free slot on a subsequent poll.
        refreshing ||= [...this.warming.values()].some(until => now < until);
        continue;
      }
      this.attempted.delete(key);
      this.attempted.set(key, now);
      if (this.attempted.size > 1000) this.attempted.delete(this.attempted.keys().next().value!);
      this.warming.set(key, now + REFRESH_WAIT_MS);
      refreshing = true;
      void this.tmdb.warmRecommendationTitle(s.kind, s.tmdb_id).catch(() => {}).finally(() => this.warming.delete(key));
    }
    const excluded = new Set(this.db.all(`SELECT DISTINCT l.kind,l.tmdb_id FROM progress p JOIN episodes e ON e.id=p.episode_id JOIN tmdb_links l ON l.media_id=e.media_id AND l.status IN ('auto','manual') WHERE p.profile_id=? AND (p.position>0 OR p.completed=1)`, profile).map(r=>keyOf(r.kind,r.tmdb_id)));
    for(const r of this.db.all(`SELECT l.kind,l.tmdb_id FROM watchlist w JOIN tmdb_links l ON l.media_id=w.media_id AND l.status IN ('auto','manual') WHERE w.profile_id=?`,profile)) excluded.add(keyOf(r.kind,r.tmdb_id));
    for (const r of this.db.all('SELECT external_key FROM recommendation_feedback WHERE profile_id=?',profile)) excluded.add(r.external_key);
    const ranked = new Map<string, { item: MetadataCandidate; score: number; bestVote: number; votes: number; reason: string }>();
    for (const s of selected) {
      const cached = seedCache.get(s.id);
      if (!cached) continue;
      const candidates = JSON.parse(cached.detail).similar as MetadataCandidate[] | undefined;
      const weight = s.weight;
      const counted = new Set<string>();
      for (const [rank,item] of (candidates || []).slice(0,18).entries()) {
        if (!valid(item)) continue;
        const key = keyOf(item.kind,item.id);
        if (counted.has(key)) continue;
        counted.add(key);
        const previous = ranked.get(key), vote = weight / (1 + rank * 0.08);
        if (!previous) {
          ranked.set(key, {item, score:vote, bestVote:vote, votes:1, reason:s.reason});
          continue;
        }
        previous.score += vote;
        previous.votes++;
        if (vote > previous.bestVote) {
          previous.bestVote = vote;
          previous.reason = s.reason;
        }
        if (!previous.item.genreIds?.length && item.genreIds?.length) previous.item = {...previous.item, genreIds:item.genreIds};
      }
    }
    const eligible = [...ranked].filter(([key]) => !excluded.has(key));
    const cards = cachedTitleCards(this.db, eligible.map(([, r]) => r.item));
    const kids = this.catalog.kids.active(profile);
    const sorted = eligible.filter(([key]) => !kids || kidsAllowed(cards.get(key)))
      .sort((a,b) => b[1].score - a[1].score || a[0].localeCompare(b[0])).slice(0,100);
    const genres = new Map<string | number, number>(), deferred: typeof sorted = [], diversified: typeof sorted = [];
    for (const entry of sorted) {
      const [key, r] = entry, card = cards.get(key);
      if (!r.item.genreIds?.length && card?.genreIds?.length) r.item = {...r.item, genreIds:card.genreIds};
      if (card?.title && /[가-힣]/.test(card.title)) r.item = {...r.item, title:card.title};
      const genre = r.item.genreIds?.[0] ?? card?.genres?.[0];
      const count = genre === undefined ? 0 : genres.get(genre) ?? 0;
      if (count >= 4) deferred.push(entry);
      else {
        diversified.push(entry);
        if (genre !== undefined) genres.set(genre, count + 1);
      }
    }
    // Supplemental provider has its own ordering; never add AniList community votes to TMDB scores.
    // Keep TMDB identity everywhere (including Shorts) and only fill up to 12 animation suggestions.
    const chosen = [...diversified,...deferred].slice(0,40).map(([key, r]) => ({
      key, item:r.item, reason:r.votes > 1 ? `${r.reason} · 추가 근거 ${r.votes-1}편` : r.reason
    }));
    const animationCount=chosen.filter(r=>r.item.genreIds?.includes(16)).length;
    if(this.anime&&this.db.settings(profile).anilistRecommendationsEnabled===true&&!kids&&animationCount<12&&chosen.length<40){
      const present=new Set([...excluded,...chosen.map(r=>r.key)]);
      let added=0,seeds=0;
      for(const seed of selected){
        const cached = seedCache.get(seed.id), card = cached?.card;
        if(!card?.genreIds?.includes(16)||!Number.isSafeInteger(card.year)||!card.originalTitle||(cached?.season ?? 0)>1)continue;
        if(++seeds>3)break;
        const animeSeed = {kind:seed.kind,id:seed.tmdb_id,title:card.title,originalTitle:card.originalTitle,year:card.year};
        const neighbors = this.anime.lookup(animeSeed);
        refreshing ||= this.anime.refreshing(animeSeed);
        for(const item of neighbors){
          const key=keyOf(item.kind,item.id);if(!valid(item)||present.has(key))continue;
          present.add(key);chosen.push({key,item,reason:`${seed.title} 기반 애니 추천 · AniList`});
          if(++added>=12-animationCount||chosen.length>=40)break;
        }
        if(added>=12-animationCount||chosen.length>=40)break;
      }
    }
    const editions = this.catalog.preferredEditions(chosen.map(r => r.item), profile);
    const items:RecommendationItem[]=chosen.map(({key,item,reason})=>{
      const id = editions.get(key);
      return {...item,key,reason,href:id?`/title/${encodeURIComponent(id)}`:`/search?q=${encodeURIComponent(item.title)}`};
    });
    return {items,status:'ready',...(refreshing?{refreshAfterMs:3000}:{})};
  }
}
