import { createHash } from 'node:crypto';
import type { MetadataKind, ShortsFeed, ShortsItem, ShortsCategory } from '@moa/shared';
import type { Catalog } from '../catalog/service.js';
import type { Store } from '../db.js';
import type { TrailerSearchTitle } from '../metadata/tmdb-trailers.js';
import { cachedTitleCards, type Tmdb } from '../metadata/tmdb.js';
import type { Recommendations } from '../profiles/recommendations.js';
import type { YouTubeTrailers, TrailerCheck } from '../metadata/youtube-trailers.js';
import { ApiFailure } from '../util.js';

const DAY = 86400_000;
const validKey = /^(tv|movie):([1-9][0-9]{0,14})$/;
const empty = (status: ShortsFeed['status']): ShortsFeed => ({status,items:[],nextCursor:null});
type VideoList = Awaited<ReturnType<Tmdb['shortTrailers']>>;
type TrailerSearch = (target: TrailerSearchTitle, signal: AbortSignal) => Promise<string | undefined>;
/** Public metadata caches may be shared. Seen history and feed decisions are always profile-scoped. */
export class Shorts {
  private videoCache = new Map<string,{expires:number;value:VideoList}>();
  private pending = new Map<string,Promise<VideoList>>();
  private prefetchWork?: Promise<VideoList>;
  private revision = -1;
  private popularCache=new Map<ShortsCategory,{items:ShortsItem[];expires:number}>();
  private popularRetry=new Map<ShortsCategory,number>();
  private popularPending=new Map<ShortsCategory,Promise<ShortsItem[]>>();
  private closed = false;
  private searchJob?: AbortController;
  private nextSearch = 0;
  private nextPrefetch = 0;
  private db: Store;
  constructor(private catalog:Catalog,private tmdb:Pick<Tmdb,'enabled'|'configurationRevision'|'shortTrailers'|'shortPopular'>,
    private recommendations:Pick<Recommendations,'get'>,
    private youtube:Pick<YouTubeTrailers,'check'>,private now=Date.now, private search?:TrailerSearch){
    const db = this.db = catalog.db;
    db.db.exec(`CREATE TABLE IF NOT EXISTS shorts_seen(
      profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
      external_key TEXT NOT NULL,seen_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,external_key));
      CREATE INDEX IF NOT EXISTS shorts_seen_time ON shorts_seen(seen_at);
      CREATE TABLE IF NOT EXISTS shorts_failures(
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        external_key TEXT NOT NULL,expires_at INTEGER NOT NULL,
        PRIMARY KEY(profile_id,external_key));
      CREATE INDEX IF NOT EXISTS shorts_failures_expiry ON shorts_failures(expires_at);
      CREATE TABLE IF NOT EXISTS shorts_trailer_search(
        external_key TEXT PRIMARY KEY, identity TEXT NOT NULL, video TEXT, expires_at INTEGER NOT NULL);`);
  }
  private state(profile:string):ShortsFeed['status'] {
    const row=this.db.get('SELECT kids FROM profiles WHERE id=?',profile);
    if(!row)throw new ApiFailure(401,'profile-required');
    if(row.kids)return 'restricted'; // Trending previews have no trustworthy age certification.
    if(this.db.settings(profile).shortsEnabled!==true)return 'disabled';
    if(!this.tmdb.enabled)return 'unconfigured';
    return 'ready';
  }
  private assert(profile:string){const state=this.state(profile);if(state!=='ready')throw new ApiFailure(state==='unconfigured'?503:403,`shorts-${state}`);}
  private cleanup(){this.db.run('DELETE FROM shorts_seen WHERE seen_at<=?',this.now()-30*DAY);this.db.run('DELETE FROM shorts_failures WHERE expires_at<=?',this.now());}
  private checkRevision(){
    if(this.revision!==this.tmdb.configurationRevision){
      this.searchJob?.abort();
      this.prefetchWork = undefined;
      this.videoCache.clear();this.pending.clear();this.popularCache.clear();this.popularPending.clear();this.popularRetry.clear();this.revision=this.tmdb.configurationRevision;
    }
  }
  private popular(category:ShortsCategory):Promise<ShortsItem[]> {
    this.checkRevision();const revision=this.revision,cached=this.popularCache.get(category);
    if(cached&&cached.expires>this.now())return Promise.resolve(cached.items);
    if((this.popularRetry.get(category)??0)>this.now())return Promise.reject(new ApiFailure(503,'shorts-unavailable'));
    let work=this.popularPending.get(category);
    if(!work){
      work=this.tmdb.shortPopular(category).then(items=>{
        if(!this.closed&&revision===this.tmdb.configurationRevision)this.popularCache.set(category,{items,expires:this.now()+30*60_000});
        return items;
      }).catch(error=>{if(!this.closed&&revision===this.tmdb.configurationRevision)this.popularRetry.set(category,this.now()+60_000);throw error;}).finally(()=>{if(this.popularPending.get(category)===work)this.popularPending.delete(category);});
      this.popularPending.set(category,work);
    }
    return work;
  }
  private category(kind: MetadataKind, genres?: number[]):ShortsCategory|undefined {
    if(!Array.isArray(genres)||!genres.length)return undefined;
    if(genres.includes(16))return 'anime';
    if(kind==='movie')return 'movie';
    if(genres.some(g=>[10763,10764,10767].includes(g)))return undefined;
    return 'series';
  }
  async feed(profile:string,cursor='0',replay=false):Promise<ShortsFeed>{
    const state=this.state(profile);if(state!=='ready')return empty(state);
    if(!/^\d{1,3}$/.test(cursor)||Number(cursor)>100)throw new ApiFailure(400,'invalid-shorts-cursor');
    this.cleanup();
    const settings=this.db.settings(profile),mode=settings.shortsMode??'mixed';
    const categories=settings.shortsCategories??['movie','series','anime'];
    const picks = mode === 'popular' ? [] : this.recommendations.get(profile).items;
    const legacyCards = cachedTitleCards(this.db, picks.filter(item => !item.genreIds?.length));
    const personal:ShortsItem[]=picks.flatMap(item=>{
      const category = this.category(item.kind, item.genreIds?.length ? item.genreIds : legacyCards.get(item.key)?.genreIds);
      if(!category||!categories.includes(category))return [];
      return [{key:item.key,kind:item.kind,tmdbId:item.id,title:item.title,poster:item.poster,year:item.year,overview:item.overview,category,
        href:`/search?q=${encodeURIComponent(item.title)}`,reason:'personal' as const}];
    });
    const popular:ShortsItem[]=[];
    let unavailable=false;
    const generation=this.tmdb.configurationRevision;
    if(mode!=='personal'||!personal.length){
      const responses=await Promise.allSettled(categories.map(category=>this.popular(category)));
      unavailable=responses.every(r=>r.status==='rejected');
      for(const response of responses)if(response.status==='fulfilled')popular.push(...response.value);
      const score=(key:string)=>createHash('sha256').update(`${profile}:${Math.floor(this.now()/DAY)}:${key}`).digest('hex');
      popular.sort((a,b)=>score(a.key).localeCompare(score(b.key)));
    }
    if(this.closed||generation!==this.tmdb.configurationRevision)return empty('unavailable');
    // A profile may be switched to kids or disabled while the shared discovery fetch is in flight.
    const finalState=this.state(profile);if(finalState!=='ready')return empty(finalState);
    const mixed:ShortsItem[]=[];
    for(let p=0,t=0;p<personal.length||t<popular.length;){
      if(p<personal.length)mixed.push(personal[p++]);
      if(p<personal.length)mixed.push(personal[p++]);
      if(t<popular.length)mixed.push(popular[t++]);
    }
    const unique=new Set<string>();
    const pool=mixed.filter(item=>{
      if(!validKey.test(item.key)||!item.title||unique.has(item.key))return false;
      unique.add(item.key);return true;
    });
    const repeatDays=settings.shortsRepeatDays??7;
    const excluded=new Set<string>(!replay&&repeatDays>0?this.db.all('SELECT external_key FROM shorts_seen WHERE profile_id=? AND seen_at>?',profile,this.now()-repeatDays*DAY).map(row=>row.external_key):[]);
    // Unplayable trailers are not watched/disliked. Even replay mode must not recycle failures.
    for(const row of this.db.all('SELECT external_key FROM shorts_failures WHERE profile_id=? AND expires_at>?',profile,this.now()))excluded.add(row.external_key);
    // Honor existing "not interested" feedback, including the popular side of a mixed feed.
    for(const row of this.db.all('SELECT external_key FROM recommendation_feedback WHERE profile_id=?',profile))excluded.add(row.external_key);
    if(settings.shortsHideWatched!==false){
      for(const row of this.db.all(`SELECT DISTINCT l.kind,l.tmdb_id FROM progress p JOIN episodes e ON e.id=p.episode_id
        JOIN tmdb_links l ON l.media_id=e.media_id AND l.status IN ('auto','manual')
        WHERE p.profile_id=? AND (p.position>0 OR p.completed=1)`,profile))excluded.add(`${row.kind}:${row.tmdb_id}`);
    }
    const items:ShortsItem[]=[];
    let index=Number(cursor);
    const remaining = pool.slice(index).filter(item => !excluded.has(item.key));
    const cards = cachedTitleCards(this.db, remaining.map(item => ({kind:item.kind,id:item.tmdbId})));
    for(;index<pool.length&&items.length<8;index++){
      const item=pool[index];if(excluded.has(item.key))continue;
      if (cards.get(item.key)?.adult) continue;
      items.push(item);
    }
    this.prefetchTrailer(profile, items);
    const editions = this.catalog.preferredEditions(items.map(item => ({kind:item.kind,id:item.tmdbId})), profile);
    const linked = items.map(item => {
      const mediaId = editions.get(item.key);
      return mediaId ? {...item,mediaId,href:`/title/${encodeURIComponent(mediaId)}`} : item;
    });
    return {status:unavailable&&!pool.length?'unavailable':'ready',items:linked,nextCursor:index<pool.length?String(index):null};
  }
  private async videos(key:string, background=false):Promise<VideoList>{
    const parts=validKey.exec(key);
    if(!parts)throw new ApiFailure(400,'invalid-shorts-key');
    const revision=this.tmdb.configurationRevision;
    this.checkRevision();
    const cached=this.videoCache.get(key);
    let value=cached&&cached.expires>this.now()?cached.value:undefined;
    if(!value){
      let work=this.pending.get(key);
      if(!work){
        // A speculative metadata request cannot consume one of the four foreground slots.
        const limit = background ? 1 : 4 + Number(Boolean(this.prefetchWork));
        if(this.pending.size >= limit)throw new ApiFailure(503,'shorts-busy');
        work=this.tmdb.shortTrailers(parts[1] as MetadataKind,Number(parts[2]), background ? 'background' : 'foreground').then(result=>{
          if(!result.stale&&!this.closed&&revision===this.tmdb.configurationRevision){
            this.videoCache.set(key,{value:result,expires:this.now()+6*3600_000});
            while(this.videoCache.size>256)this.videoCache.delete(this.videoCache.keys().next().value!);
          }
          return result;
        }).finally(()=>{
          if(this.pending.get(key)===work)this.pending.delete(key);
          if(this.prefetchWork===work)this.prefetchWork=undefined;
        });
        if(background)this.prefetchWork=work;
        this.pending.set(key,work);
      }
      try{value=await work;}catch{throw new ApiFailure(503,'shorts-unavailable');}
    }
    if(this.closed||revision!==this.tmdb.configurationRevision)throw new ApiFailure(503,'shorts-unavailable');
    return value;
  }

  private localized(profile: string, key: string, value: VideoList): string | undefined {
    const search = this.search;
    if (!search || !value.search || value.adult) return;
    const target: TrailerSearchTitle = {...value.search, kind:key.startsWith('tv:') ? 'tv' : 'movie'};
    const now = this.now(), identity = JSON.stringify(target);
    const cached = this.db.get('SELECT video FROM shorts_trailer_search WHERE external_key=? AND identity=? AND expires_at>?',
      key, identity, now);
    if (cached) return cached.video ?? undefined;
    if (this.searchJob || this.nextSearch > now) return;
    const job = new AbortController(), revision = this.revision;
    this.searchJob = job;
    this.nextSearch = now + 30_000;
    const signal = AbortSignal.any([job.signal, AbortSignal.timeout(40_000)]);
    // Give the playback request its existing candidates before starting a separate, bounded CLI.
    setImmediate(async () => {
      try {
        if (job.signal.aborted || revision !== this.tmdb.configurationRevision || this.state(profile) !== 'ready') return;
        const video = await search(target, signal);
        signal.throwIfAborted();
        if (revision !== this.tmdb.configurationRevision) return;
        if (video !== undefined && !/^[A-Za-z0-9_-]{11}$/.test(video)) return;
        this.db.run('INSERT OR REPLACE INTO shorts_trailer_search VALUES(?,?,?,?)', key, identity, video ?? null,
          this.now() + (video ? 30*DAY : 6*3600_000));
        this.db.run('DELETE FROM shorts_trailer_search WHERE expires_at<=? OR external_key IN (SELECT external_key FROM shorts_trailer_search ORDER BY expires_at DESC LIMIT -1 OFFSET 512)',this.now());
      } catch {
        if (!job.signal.aborted) this.nextSearch = this.now() + 5*60_000;
      } finally { this.searchJob = undefined; }
    });
  }

  private prefetchTrailer(profile: string, items: ShortsItem[]) {
    // Prepare one upcoming swipe. The first card uses the usual foreground path.
    if (!this.search || this.searchJob || this.now() < Math.max(this.nextPrefetch,this.nextSearch)) return;
    const item = items.slice(2).find(({key}) => !this.videoCache.has(key));
    if (!item) return;
    this.nextPrefetch = this.now() + 30_000;
    const revision = this.tmdb.configurationRevision;
    setImmediate(async () => {
      try {
        if (this.closed || revision !== this.tmdb.configurationRevision || this.state(profile) !== 'ready') return;
        const value = await this.videos(item.key, true);
        if (!this.closed && revision === this.tmdb.configurationRevision && this.state(profile) === 'ready') this.localized(profile,item.key,value);
      } catch { /* Foreground playback can retry normally. */ }
    });
  }

  async trailers(profile:string,key:string):Promise<TrailerCheck>{
    this.assert(profile);
    if(this.closed)throw new ApiFailure(503,'shorts-unavailable');
    const revision=this.tmdb.configurationRevision;
    const value=await this.videos(key);
    this.assert(profile);
    if(this.closed||revision!==this.tmdb.configurationRevision)throw new ApiFailure(503,'shorts-unavailable');
    if(value.adult)return {trailers:[],checked:true};
    const preferred=this.localized(profile,key,value);
    // Native playback tries two IDs. Reserve the second slot for the official English fallback.
    const candidates=preferred
      ? [...new Set([preferred,...(value.englishFallback ? [value.englishFallback] : []),...value.trailers])].slice(0,5)
      : value.trailers;
    const result=await this.youtube.check(candidates);
    this.assert(profile);
    if(this.closed||revision!==this.tmdb.configurationRevision)throw new ApiFailure(503,'shorts-unavailable');
    return result;
  }
  // Both actions suppress repeats temporarily; neither is a recommendation dislike or episode view.
  seen(profile:string,key:string){this.exclude(profile,key);}
  skip(profile:string,key:string){this.exclude(profile,key);}
  private exclude(profile:string,key:string){
    this.assert(profile);if(!validKey.test(key))throw new ApiFailure(400,'invalid-shorts-key');
    this.cleanup();
    this.db.run('INSERT INTO shorts_seen VALUES(?,?,?) ON CONFLICT(profile_id,external_key) DO UPDATE SET seen_at=excluded.seen_at',profile,key,this.now());
    // Bound the feature's persistent footprint even for very active viewers.
    this.db.run('DELETE FROM shorts_seen WHERE profile_id=? AND external_key NOT IN (SELECT external_key FROM shorts_seen WHERE profile_id=? ORDER BY seen_at DESC LIMIT 2000)',profile,profile);
  }
  failed(profile:string,key:string,reason:'unavailable'|'temporary'){
    this.assert(profile);
    if(!validKey.test(key)||!['unavailable','temporary'].includes(reason))throw new ApiFailure(400,'invalid-shorts-failure');
    this.cleanup();
    const ttl=reason==='unavailable'?Math.max(1,this.db.settings(profile).shortsRepeatDays??7)*DAY:3600_000;
    this.db.run('INSERT INTO shorts_failures VALUES(?,?,?) ON CONFLICT(profile_id,external_key) DO UPDATE SET expires_at=MAX(shorts_failures.expires_at,excluded.expires_at)',profile,key,this.now()+ttl);
    this.db.run('DELETE FROM shorts_failures WHERE profile_id=? AND external_key NOT IN (SELECT external_key FROM shorts_failures WHERE profile_id=? ORDER BY expires_at DESC LIMIT 2000)',profile,profile);
  }
  reset(profile:string){this.db.transaction(()=>{this.db.run('DELETE FROM shorts_seen WHERE profile_id=?',profile);this.db.run('DELETE FROM shorts_failures WHERE profile_id=?',profile);});}
  close(){this.closed=true;this.searchJob?.abort();this.videoCache.clear();this.pending.clear();this.popularCache.clear();this.popularPending.clear();this.popularRetry.clear();}
}
