import { audioPriority, formatAudioPriority, type AudioHints } from './trailer-audio.js';
import { Readable } from 'node:stream';
import { capturedMasters, ExtractorPool, SharedExtractorFailure, type ExtractorOptions } from './extractor.js';
export { extractorFailure } from './extractor.js';
import { createHash, randomBytes } from 'node:crypto';
import { publicStream } from '../sources/extensions/index.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ApiFailure } from '../util.js';
import { subtitleDocument } from '../translation/subtitle.js';
import { rewritePlaylist } from '../playback/remote.js';

type Caption={url:string;lang:string;label:string;auto:boolean};
type Mp4Fallback = {url:string; headers:Record<string,string>; priority:number};
export type NativeTrailer = { videoId?:string; title?:string; subtitles?:Caption[]; url:string; mime:'video/mp4'|'application/vnd.apple.mpegurl'; headers:Record<string,string>; master?:boolean; audioHints?:AudioHints; snapshot?:CachedAsset; mp4Fallback?:Mp4Fallback };
export type TrailerExtractor = (id:string,signal:AbortSignal,proxy?:string)=>Promise<NativeTrailer>;
const fail = (status=502,code='shorts-native-unavailable')=>new ApiFailure(status,code);
const token=()=>randomBytes(24).toString('base64url');
const TTL=10*60_000, BYTE_LIMIT=128*1024*1024;

/** Only media endpoints returned by the fixed YouTube extractor. publicStream also pins public DNS on every hop. */
export function trailerMediaUrl(value:unknown):string {
  if(typeof value!=='string'||value.length>16384)throw fail();
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.port||!/(^|\.)googlevideo\.com$/.test(u.hostname))throw fail();
  return u.href;
}
export function trailerCaptionUrl(value:unknown):string {
  if(typeof value!=='string'||value.length>16384)throw fail();
  const u=new URL(value);
  if(u.protocol!=='https:'||u.username||u.password||u.port||!['www.youtube.com','youtube.com'].includes(u.hostname)||u.pathname!=='/api/timedtext')throw fail();
  return u.href;
}
function captions(value:any):Caption[]{
  const found:Caption[]=[];
  for(const [auto,source] of [[false,value.subtitles],[true,value.automatic_captions]] as const){
    if(!source||typeof source!=='object')continue;
    for(const [lang,entries] of Object.entries(source)){
      if(!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{1,8}){0,3}$/.test(lang)||!Array.isArray(entries))continue;
      for(const row of entries){
        try{
          if(row.ext!=='vtt')continue;
          const url=trailerCaptionUrl(row.url);
          // Original ASR only: translated variants use MOA's explicit translation setting.
          if(new URL(url).searchParams.has('tlang'))continue;
          const normalized=lang.replace(/-orig$/i,'');
          if(!found.some(c=>c.lang===normalized&&c.auto===auto))found.push({url,lang:normalized,label:typeof row.name==='string'?row.name.slice(0,80):normalized,auto});break;
        }catch{/* Ignore unsupported caption endpoints. */}
      }
    }
  }
  return found.sort((a,b)=>Number(b.lang.startsWith('ko'))-Number(a.lang.startsWith('ko'))||Number(a.auto)-Number(b.auto)).slice(0,24);
}
function mediaHeaders(value:any,format:any) {
  const headers:Record<string,string>={};
  for(const [key,v] of Object.entries({...value.http_headers,...format.http_headers}))
    if(/^(user-agent|referer|origin|accept-language)$/i.test(key)&&typeof v==='string'&&v.length<=2048&&!/[\r\n]/.test(v))headers[key]=v;
  return headers;
}
export function selectNativeTrailer(value:any,id:string):NativeTrailer {
  if(!value||value.id!==id||value.is_live||value.has_drm||!Number.isFinite(value.duration)||value.duration<=0||value.duration>600)throw fail(422,'shorts-native-unsupported');
  const formats: any[] = Array.isArray(value.formats) ? value.formats : [];
  const audioByMaster = new Map<string, Map<string,number>>();
  for (const f of formats) {
    if (!f || f.has_drm || f.vcodec !== 'none' || (f.acodec && !/^(?:mp4a(?:\.|$)|aac$)/i.test(f.acodec)) || !f.manifest_url || typeof f.url !== 'string'
      || !['m3u8_native','m3u8'].includes(f.protocol)) continue;
    const hints = audioByMaster.get(f.manifest_url) ?? new Map<string,number>();
    hints.set(f.url, formatAudioPriority(f));
    audioByMaster.set(f.manifest_url,hints);
  }

  const choices: { format:any; url:string; master:boolean; priority:number; hints?:AudioHints; snapshot?:CachedAsset }[] = [];
  const masters = new Set<string>();
  for (const f of formats) {
    if (!f || f.has_drm || !/^avc1/.test(f.vcodec) || !(f.height > 0 && f.height <= 720)) continue;
    const hls = ['m3u8_native','m3u8'].includes(f.protocol);
    if (!hls && f.protocol !== 'https') continue;
    const muxed = f.ext === 'mp4' && /^mp4a/.test(f.acodec);
    if (muxed) {
      try {
        choices.push({format:f, url:trailerMediaUrl(f.url), master:false, priority:formatAudioPriority(f)});
      } catch { /* An independently validated master can still be playable. */ }
    }
    if (!hls || !f.manifest_url || masters.has(f.manifest_url)) continue;
    try {
      const url = trailerMediaUrl(f.manifest_url);
      masters.add(f.manifest_url);
      const hints = audioByMaster.get(f.manifest_url);
      const raw = value[capturedMasters]?.[url];
      const snapshot = raw === undefined ? undefined : masterSnapshot(url,raw,hints);
      // Only an unseen master can provisionally compete on rendition hints.
      const priority = snapshot?.priority ?? (hints ? Math.max(0,...hints.values()) : 0);
      choices.push({format:f, url, master:true, priority, hints, snapshot:snapshot?.asset});
    } catch { /* another playable format may exist */ }
  }
  // At equal audio priority retain muxed-first, highest resolution and stable master order.
  choices.sort((a,b) => b.priority-a.priority || Number(a.master)-Number(b.master)
    || (a.master ? 0 : b.format.height-a.format.height));
  const best = choices[0];
  if (best) {
    const mp4 = best.master && choices.find(choice=>choice.format.protocol==='https');
    const headers = mediaHeaders(value,best.format);
    return {videoId:id,title:typeof value.title==='string'?value.title.slice(0,300):'Trailer',subtitles:captions(value),
      url:best.url,headers,mime:best.format.protocol==='https'?'video/mp4':'application/vnd.apple.mpegurl',
      ...(best.master ? {master:true, audioHints:best.hints, snapshot:best.snapshot} : {}),
      ...(mp4 ? {mp4Fallback:{url:mp4.url, headers:mediaHeaders(value,mp4.format), priority:mp4.priority}} : {})};
  }
  throw fail(422,'shorts-native-unsupported');
}

/** Keep browser-compatible, bounded video variants and their matching audio renditions together. */
function rankedMaster(body:string, base?:string, hints?:AudioHints) {
  const lines=body.split(/\r?\n/).map(line=>line.trim());
  if(lines[0]!=='#EXTM3U')throw fail();
  const attr=(line:string)=>Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(m=>[m[1],m[2].replace(/^"|"$/g,'')]));
  const groups = new Map<string, {line:string; priority:number; unnamed:boolean; uri:boolean}[]>();
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:')) continue;
    const a = attr(line);
    if (a.TYPE !== 'AUDIO' || !a['GROUP-ID']) continue;
    const hinted = a.URI ? hints?.get(URL.parse(a.URI,base)?.href ?? a.URI) ?? 0 : 0;
    const name = a.NAME === 'Default' ? '' : a.NAME;
    const priority = audioPriority(name,undefined,a.DEFAULT === 'YES',hinted);
    const unnamed = !a.LANGUAGE && !name && !hinted;
    const group = groups.get(a['GROUP-ID']) ?? [];
    group.push({line,priority,unnamed,uri:Boolean(a.URI)});
    groups.set(a['GROUP-ID'],group);
  }
  const variants:{line:string;url:string;group:string;priority:number}[]=[];
  for(let i=0;i<lines.length;i++){
    if(!lines[i].startsWith('#EXT-X-STREAM-INF:'))continue;
    const a=attr(lines[i]),codecs=(a.CODECS||'').split(',').map(c=>c.trim());
    const height=Number((a.RESOLUTION||'').split('x')[1]),url=lines[i+1];
    if(!(height>0&&height<=720)||!url||url.startsWith('#')||!codecs.some(c=>/^avc1\./.test(c))||!codecs.some(c=>/^mp4a\./.test(c))||codecs.some(c=>! /^(avc1|mp4a)\./.test(c)))continue;
    const tracks = groups.get(a.AUDIO);
    if(a.AUDIO && !tracks?.some(t=>t.uri || (t.priority > 0 && !t.unnamed)))continue;
    const priority = tracks ? Math.max(...tracks.map(t=>t.priority)) : 0;
    variants.push({line:lines[i],url,group:a.AUDIO,priority});
  }
  if(!variants.length)throw fail(422,'shorts-native-unsupported');
  const priority = Math.max(...variants.map(v=>v.priority));
  const selected = variants.filter(v=>v.priority===priority);
  const kept = new Set<string>();
  let routePriority = 0;
  for (const group of new Set(selected.map(v=>v.group))) {
    const tracks = groups.get(group);
    if (!tracks) continue;
    // The usual single unnamed "Default" carries no evidence for switching away from MP4.
    if (tracks.length > 1 || !tracks[0].unnamed) routePriority = priority;
    if (priority) kept.add(tracks.find(t=>t.priority===priority)!.line);
    else for (const track of tracks) kept.add(track.line);
  }
  return {priority:routePriority, body:['#EXTM3U',...lines.filter(line=>/^#EXT-X-(VERSION:|INDEPENDENT-SEGMENTS$)/.test(line)),
    ...lines.filter(line=>kept.has(line)),...selected.flatMap(v=>[v.line,v.url]),''].join('\n')};
}

export function selectTrailerMaster(body:string, base?:string, hints?:AudioHints):string {
  return rankedMaster(body,base,hints).body;
}

export function ytDlpExtractor(binary: string, options?: ExtractorOptions) {
  const pool = new ExtractorPool(binary, options);
  const extract: TrailerExtractor = async (id, signal, proxy) => {
    const raw = await pool.extract(id, signal, proxy);
    try { return selectNativeTrailer(raw, id); }
    catch (error) { if (error instanceof ApiFailure) throw error; throw fail(); }
  };
  return Object.assign(extract, { close: () => pool.close() });
}

// Signed media URLs carry Unix seconds in either the query or an HLS path component.
function signedReuseUntil(value:string){
  const url=new URL(value);
  const stamps=[...url.searchParams.getAll('expire'),...Array.from(url.pathname.matchAll(/\/expire\/(\d+)(?=\/|$)/g),match=>match[1])];
  return Math.min(Infinity,...stamps.filter(stamp=>/^\d+$/.test(stamp)).map(stamp=>Number(stamp)*1000-30_000));
}

const PLAYLIST_LIMIT = 512*1024;
function masterSnapshot(url:string,raw:unknown,hints?:AudioHints) {
  if(typeof raw!=='string'||Buffer.byteLength(raw)>PLAYLIST_LIMIT||/#EXT-X-(?:(?:SESSION-)?KEY:|DEFINE:)|\{\$/.test(raw))throw fail();
  const {body:filtered,priority}=rankedMaster(raw,url,hints);
  let until=signedReuseUntil(url);
  rewritePlaylist(filtered,url,child=>{
    until=Math.min(until,signedReuseUntil(trailerMediaUrl(child)));
    return child;
  });
  const body=Buffer.from(filtered);
  return {priority,asset:{body,type:'application/vnd.apple.mpegurl',url,start:0,total:body.length,until}};
}

function useMp4(selected:NativeTrailer,mp4:Mp4Fallback):NativeTrailer {
  return {videoId:selected.videoId,title:selected.title,subtitles:selected.subtitles,url:mp4.url,headers:mp4.headers,mime:'video/mp4'};
}

type Quality='auto'|'360p'|'480p'|'720p';
type CachedAsset={body:Buffer;type:string;url:string;start:number;total:number;until?:number};
type Asset={url:string;headers:Record<string,string>;playlist:boolean;master?:boolean;audioHints?:AudioHints;cached?:CachedAsset;loading?:Promise<void>};
type CaptionAsset=Caption & {content?:string;loading?:Promise<string>};
type Extraction={abort:AbortController;result:Promise<NativeTrailer>;users:number;foreground:number};
type HomeReservation={key:string;policy:string;leaseExpires:number};
type Session={home?:HomeReservation;spare:boolean;captions:Map<string,CaptionAsset>;title:string;videoId:string;cleanups:Map<string,()=>void>;profile:string;expires:number;proxy?:string;abort:AbortController;assets:Map<string,Asset>;bytes:number;active:number;cacheKey:string;priming?:Promise<{ready:boolean}>;warming?:Promise<{ready:boolean}>};
/** Bounded, memory-only media leases. Neither URLs nor extraction metadata go to clients or persistent caches. */
export class NativeShorts {
  private sessions=new Map<string,Session>();
  private pending=new Map<string,Extraction>();
  private resolved=new Map<string,{value:NativeTrailer;expires:number}>();
  private sweep:ReturnType<typeof setInterval>;
  private closed=false;
  private warming=0;
  private captionLoads=0;
  constructor(private extractor:(TrailerExtractor & {close?:()=>void})|undefined,private transport=publicStream,private now=Date.now){
    this.sweep=setInterval(()=>{
      const now=this.now();
      for(const [id,s] of this.sessions)if(s.expires<=now)this.release(id);
      for(const [key,entry] of this.resolved)if(entry.expires<=now)this.resolved.delete(key);
    },30_000);
    this.sweep.unref();
  }
  get available(){return Boolean(this.extractor)&&!this.closed;}
  get busy(){return this.pending.size>0||[...this.sessions.values()].some(s=>s.expires>this.now());}
  owner(id:string){return this.sessions.get(id)?.profile;}
  release(id:string,profile?:string){const s=this.sessions.get(id);if(s&&(!profile||s.profile===profile)){s.abort.abort();this.sessions.delete(id);for(const cleanup of s.cleanups.values()){try{cleanup();}catch{}}s.cleanups.clear();}}
  private asset(id:string,s:Session,asset:Asset){
    trailerMediaUrl(asset.url);
    if(s.home)s.expires=Math.min(s.expires,signedReuseUntil(asset.url));
    for(const [key,prior] of s.assets)if(prior.url===asset.url)return `/api/playback/${id}/shorts/${key}`;
    if(s.assets.size>=1024)throw fail();
    const key=token();s.assets.set(key,asset);return `/api/playback/${id}/shorts/${key}`;
  }
  // Decide the root MIME before issuing a lease. The two routes can require different headers.
  private async confirmMaster(selected:NativeTrailer,signal:AbortSignal,proxy?:string) {
    const mp4=selected.mp4Fallback;
    if(!mp4 || selected.snapshot)return selected;
    const check=AbortSignal.any([signal,AbortSignal.timeout(3_000)]);
    try {
      const {url,response}=await this.transport(trailerMediaUrl(selected.url),selected.headers,check,proxy);
      try {
        if(response.statusCode!==200)throw fail();
        const base=trailerMediaUrl(url),chunks:Buffer[]=[];
        let bytes=0;
        for await(const chunk of response){
          bytes+=chunk.length;
          if(bytes>PLAYLIST_LIMIT)throw fail();
          chunks.push(Buffer.from(chunk));
        }
        check.throwIfAborted();
        const {priority,asset}=masterSnapshot(base,Buffer.concat(chunks).toString('utf8'),selected.audioHints);
        if(priority>mp4.priority)return {...selected,snapshot:asset};
      } finally { response.destroy(); }
    } catch { signal.throwIfAborted(); }
    return useMp4(selected,mp4);
  }
  private async extract(key:string,ids:string[],signal:AbortSignal,proxy?:string){
    let lastError:ApiFailure|undefined;
    for(const candidate of ids.slice(0,2)){
      signal.throwIfAborted();
      let selected:NativeTrailer;
      try{
        selected=await this.extractor!(candidate,signal,proxy);
        selected=await this.confirmMaster(selected,signal,proxy);
      }catch(error){
        signal.throwIfAborted();
        if(error instanceof ApiFailure){
          if(error instanceof SharedExtractorFailure||error.statusCode===503)throw error;
          if(error.statusCode!==422)lastError=error;
        }else lastError=fail();
        continue;
      }
      signal.throwIfAborted();
      const {snapshot,...metadata}=selected;
      // A cached HLS decision with an MP4 alternative must retain its checked master.
      const retained=selected.mp4Fallback ? snapshot : undefined;
      const expires=Math.min(this.now()+120_000,signedReuseUntil(selected.url),retained?.until??Infinity);
      if(expires>this.now() && (!retained || this.cacheFits(0,retained))){
        if(this.resolved.size>=64)this.resolved.delete(this.resolved.keys().next().value!);
        this.resolved.set(key,{value:retained ? selected : metadata,expires});
      }
      return selected;
    }
    throw lastError||fail(422,'shorts-native-unavailable');
  }
  private async reference(key:string,ids:string[],signal:AbortSignal,proxy:string|undefined,spare:boolean):Promise<NativeTrailer>{
    signal.throwIfAborted();
    if(!this.available)throw fail(503,'shorts-native-unconfigured');
    const cached=this.resolved.get(key);
    if(cached&&cached.expires>this.now())return cached.value;
    let work=this.pending.get(key);
    if(!work&&spare&&this.pending.size>=1)throw fail(503,'shorts-native-deferred');
    if(!work&&this.pending.size>=2){
      const background=[...this.pending.values()].find(job=>!job.foreground);
      if(!background)throw fail(503,'shorts-native-busy');
      background.abort.abort(fail(503,'shorts-native-deferred'));
      await background.result.catch(()=>{});
      return this.reference(key,ids,signal,proxy,spare);
    }
    if(work?.abort.signal.aborted){
      await work.result.catch(()=>{});
      return this.reference(key,ids,signal,proxy,spare);
    }
    if(!work){
      const abort=new AbortController();
      const result=this.extract(key,ids,abort.signal,proxy).finally(()=>this.pending.delete(key));
      work={abort,result,users:0,foreground:0};
      this.pending.set(key,work);
    }
    const job=work;
    job.users++;if(!spare)job.foreground++;
    return new Promise<NativeTrailer>((resolve,reject)=>{
      let done=false;
      const finish=()=>{
        if(done)return false;
        done=true;signal.removeEventListener('abort',cancel);
        job.users--;if(!spare)job.foreground--;
        return true;
      };
      const cancel=()=>{
        if(!finish())return;
        if(!job.users)job.abort.abort();
        reject(signal.reason);
      };
      signal.addEventListener('abort',cancel,{once:true});
      job.result.then(value=>{if(finish())resolve(value);},error=>{if(finish())reject(error);});
      if(signal.aborted)cancel();
    });
  }
  async prepare(profile:string,ids:string[],signal:AbortSignal,proxy?:string,spare=false,quality:Quality='auto'){
    const cacheKey=createHash('sha256').update(JSON.stringify([profile,proxy||'',ids.slice(0,2)])).digest('hex');
    let selected=await this.reference(cacheKey,ids,signal,proxy,spare);
    signal.throwIfAborted();if(!this.available)throw fail(503,'shorts-native-unconfigured');
    for(const [id,s] of this.sessions)if(s.expires<=this.now())this.release(id);
    const own=[...this.sessions].filter(([,s])=>s.profile===profile);
    if(own.length>=3){
      if(spare)throw fail(503,'shorts-native-deferred');
      this.release((own.find(([,s])=>s.spare)??own[0])[0]);
    }
    if(this.sessions.size>=32){
      const idle=[...this.sessions].find(([,s])=>s.spare);
      if(spare||!idle)throw fail(503,spare?'shorts-native-deferred':'shorts-native-busy');
      this.release(idle[0]);
    }
    const id=token(),s:Session={spare,profile,expires:this.now()+TTL,proxy,abort:new AbortController(),assets:new Map(),bytes:0,active:0,cacheKey,title:selected.title||'Trailer',videoId:selected.videoId||ids[0],captions:new Map(),cleanups:new Map()};
    const {snapshot}=selected;
    const cached=snapshot&&(snapshot.until??Infinity)>this.now()&&this.cacheFits(0,snapshot)?snapshot:undefined;
    if(!cached && selected.mp4Fallback)selected=useMp4(selected,selected.mp4Fallback);
    const url=this.asset(id,s,{url:selected.url,headers:selected.headers,master:selected.master,audioHints:selected.audioHints,playlist:selected.mime!=='video/mp4',cached});
    this.sessions.set(id,s);
    // Speculative leases keep their existing explicit warm policy.
    if(cached&&!spare)s.priming=this.prefetch(id,s,signal,quality,true);
    const subtitles=(selected.subtitles||[]).map(caption=>{
      const key=token();s.captions.set(key,{...caption});
      return {id:key,label:caption.label,lang:caption.lang,auto:caption.auto,url:`/api/playback/${id}/shorts-captions/${key}`};
    });
    return {sessionId:id,url,mime:selected.mime,subtitles};
  }
  canReserveHome(profile:string){
    const live=[...this.sessions.values()].filter(s=>s.expires>this.now());
    const own=live.filter(s=>s.profile===profile);
    return this.available&&this.pending.size===0&&live.length<32&&own.length<3&&!own.some(s=>s.home);
  }
  reserveHome(id:string,profile:string,key:string,policy:string){
    const s=this.current(id,profile);
    if([...this.sessions.values()].some(other=>other.profile===profile&&other.home&&other.expires>this.now()))throw fail(503,'shorts-native-deferred');
    s.home={key,policy,leaseExpires:s.expires};
    const root=s.assets.values().next().value!;
    s.expires=Math.min(s.expires,this.now()+120_000,signedReuseUntil(root.url),root.cached?.until??Infinity);
    if(s.expires<=this.now())throw fail(410,'shorts-native-expired');
    return s.expires-this.now();
  }
  claimHome(id:string,profile:string,key:string,firstKey:string|undefined,policy:string,proxy?:string){
    const s=this.current(id,profile,true);
    if(!s.home)throw fail(409,'shorts-home-claimed');
    if(s.home.key!==key||key!==firstKey||s.home.policy!==policy||s.proxy!==proxy){
      this.release(id,profile);
      throw fail(409,'shorts-home-changed');
    }
    s.expires=s.home.leaseExpires;s.home=undefined;s.spare=false;
  }
  private current(id:string,profile?:string,allowHome=false){
    const s=this.sessions.get(id);
    if(!s||s.expires<=this.now()){this.release(id);throw fail(410,'shorts-native-expired');}
    if(profile&&s.profile!==profile)throw fail(403,'session-profile-mismatch');
    if(s.home&&!allowHome)throw fail(409,'shorts-home-unclaimed');
    return s;
  }
  onRelease(id:string,profile:string,key:string,cleanup:()=>void){this.current(id,profile).cleanups.set(key,cleanup);}
  async caption(id:string,track:string,profile:string,signal:AbortSignal){
    const s=this.current(id,profile),caption=s.captions.get(track);
    if(!caption)throw fail(404,'subtitle-not-found');
    if(!caption.content){
      if(!caption.loading){
        if(this.captionLoads>=4)throw fail(429,'shorts-native-busy');
        this.captionLoads++;
        const combined=AbortSignal.any([s.abort.signal,AbortSignal.timeout(15_000)]);
        const root=s.assets.values().next().value!;
        caption.loading=(async()=>{
          const result=await this.transport(trailerCaptionUrl(caption.url),root.headers,combined,s.proxy);
          try{
            trailerCaptionUrl(result.url);
            if(result.response.statusCode!==200)throw fail(502,'shorts-subtitles-unavailable');
            const chunks:Buffer[]=[];let bytes=0;
            for await(const chunk of result.response){bytes+=chunk.length;if(bytes>1024*1024)throw fail(413,'shorts-subtitles-too-large');chunks.push(Buffer.from(chunk));}
            combined.throwIfAborted();
            const document=subtitleDocument(Buffer.concat(chunks).toString('utf8'),'vtt');
            const content=document.render(Object.fromEntries(document.lines.map(line=>[String(line.id),line.text])));
            const own=[...s.captions.values()].reduce((n,c)=>n+Buffer.byteLength(c.content||''),0);
            const total=[...this.sessions.values()].reduce((n,row)=>n+[...row.captions.values()].reduce((m,c)=>m+Buffer.byteLength(c.content||''),0),0);
            if(own+Buffer.byteLength(content)>4*1024*1024||total+Buffer.byteLength(content)>16*1024*1024)throw fail(429,'shorts-native-busy');
            caption.content=content;
            return caption.content;
          }finally{result.response.destroy();}
        })().catch(error=>{if(error instanceof ApiFailure)throw error;throw fail(502,'shorts-subtitles-unavailable');}).finally(()=>{this.captionLoads--;});
      }
      const loading=caption.loading;
      try{await loading;}finally{if(caption.loading===loading)caption.loading=undefined;}
    }
    signal.throwIfAborted();this.current(id,profile);
    return {content:caption.content!,format:'vtt',sourceLabel:caption.label,sourceLanguage:caption.lang,title:s.title,videoId:s.videoId};
  }
  private cacheFits(bytes:number,snapshot?:CachedAsset){
    // Joined leases and the extraction cache can share a single master buffer.
    const held=new Set<CachedAsset>();
    if(snapshot)held.add(snapshot);
    for(const {value} of this.resolved.values())if(value.snapshot)held.add(value.snapshot);
    for(const session of this.sessions.values())
      for(const asset of session.assets.values())if(asset.cached)held.add(asset.cached);
    for(const asset of held)bytes+=asset.body.length;
    return bytes<=32*1024*1024;
  }
  private expireSnapshot(asset:Asset){
    if(asset.cached?.until!==undefined&&asset.cached.until<=this.now())asset.cached=undefined;
  }
  /** Initial bytes only, no playback. A cancelled warmer never cancels foreground media. */
  async warm(id:string,profile:string,signal:AbortSignal,quality:Quality='auto'):Promise<{ready:boolean}>{
    const s=this.current(id,profile,true);
    if(s.priming)await s.priming;
    if(s.warming)return s.warming;
    if(this.warming>=2)return {ready:false};
    return s.warming=this.prefetch(id,s,signal,quality,false);
  }
  private async prefetch(id:string,s:Session,signal:AbortSignal,quality:Quality,playlistsOnly:boolean){
    if(this.warming>=2)return {ready:false};
    this.warming++;
    const combined=AbortSignal.any([signal,s.abort.signal,AbortSignal.timeout(12_000)]);
    let received=0;
    const load=async(asset:Asset,range?:string)=>{
      this.expireSnapshot(asset);
      if(asset.cached)return;
      if(asset.loading)return asset.loading;
      const pending=(async()=>{
        const out=await this.transport(asset.url,{...asset.headers,...(range?{Range:range}:{})},combined,s.proxy);
        const response=out.response,type=String(response.headers['content-type']||'');
        try{
          if(s.home)s.expires=Math.min(s.expires,signedReuseUntil(out.url));
          if(![200,206].includes(response.statusCode||0)||!/^(video\/|audio\/|application\/(?:octet-stream|[^;]*mpegurl))/i.test(type))throw fail();
          const chunks:Buffer[]=[];let bytes=0;
          for await(const chunk of response){bytes+=chunk.length;received+=chunk.length;s.bytes+=chunk.length;
            if(bytes>(asset.playlist?PLAYLIST_LIMIT:2*1024*1024)||received>8*1024*1024||s.bytes>BYTE_LIMIT)throw fail();
            chunks.push(Buffer.from(chunk));
          }
          combined.throwIfAborted();
          const contentRange=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers['content-range']||''));
          if(response.statusCode===206&&!contentRange)throw fail();
          if(!this.cacheFits(bytes))throw fail();
          asset.cached={body:Buffer.concat(chunks),type,url:out.url,start:contentRange?Number(contentRange[1]):0,total:contentRange?Number(contentRange[3]):bytes};
        }finally{response.destroy();}
      })();
      asset.loading=pending;
      try{await pending;}finally{if(asset.loading===pending)asset.loading=undefined;}
    };
    const child=(parent:Asset,url:string,playlist:boolean)=>{
      const target=trailerMediaUrl(new URL(url,parent.cached?.url||parent.url).href);
      const key=this.asset(id,s,{url:target,headers:parent.headers,playlist}).split('/').at(-1)!;
      return s.assets.get(key)!;
    };
    const segment=async(asset:Asset)=>{
      await load(asset);
      const body=asset.cached!.body.toString('utf8');
      if(!body.startsWith('#EXTM3U')||/#EXT-X-(?:SESSION-)?KEY:[^\n]*METHOD=(?!NONE)/.test(body))throw fail();
      // Up to six seconds/three fragments, with the matching initialization segment only.
      const urls:string[]=[];let map:string|undefined,duration=0,nextDuration=0;
      for(const line of body.split(/\r?\n/).map(x=>x.trim())){
        if(line.startsWith('#EXT-X-BYTERANGE:'))throw fail();
        if(line.startsWith('#EXT-X-MAP:')){if(urls.length)break;map=/URI="([^"]+)"/.exec(line)?.[1];if(!map||/BYTERANGE=/.test(line))throw fail();}
        if(line==='#EXT-X-DISCONTINUITY'&&urls.length)break;
        if(line.startsWith('#EXTINF:'))nextDuration=parseFloat(line.slice(8));
        if(line&&!line.startsWith('#')){
          urls.push(line);duration+=Number.isFinite(nextDuration)?nextDuration:0;nextDuration=0;
          if(urls.length>=3||duration>=6)break;
        }
      }
      if(map)await load(child(asset,map,false));
      for(const url of urls)await load(child(asset,url,false));
    };
    try{
      const root=s.assets.values().next().value!;
      if(!root.playlist){await load(root,'bytes=0-524287');return {ready:true};}
      await load(root);
      if(!root.master){await segment(root);return {ready:true};}
      const body=selectTrailerMaster(root.cached!.body.toString('utf8'),root.cached!.url,root.audioHints),lines=body.split('\n');
      const variants=lines.flatMap((line,i)=>{const h=Number(/RESOLUTION=\d+x(\d+)/.exec(line)?.[1]);return line.startsWith('#EXT-X-STREAM-INF:')&&h?[{height:h,url:lines[i+1],audio:/AUDIO="([^"]+)"/.exec(line)?.[1]}]:[];}).sort((a,b)=>a.height-b.height);
      const height=(variants.filter(v=>v.height<=(quality==='auto'?360:parseInt(quality,10))).at(-1)||variants[0])?.height;
      const picked=variants.find(v=>v.height===height);if(!picked)throw fail();
      // Match the player's initial quality; auto begins at 360p.
      const audio=lines.find(line=>line.startsWith('#EXT-X-MEDIA:')&&line.includes('TYPE=AUDIO')&&line.includes(`GROUP-ID="${picked.audio}"`));
      const audioUrl=audio&&/URI="([^"]+)"/.exec(audio)?.[1];
      // At most two tracks per warmer, two warmers globally; wait for both before freeing capacity.
      const fetchTrack=playlistsOnly?load:segment;
      const assets=[child(root,picked.url,true),...(audioUrl?[child(root,audioUrl,true)]:[])];
      const tracks=await Promise.allSettled(assets.map(asset=>fetchTrack(asset)));
      if(tracks.some(r=>r.status==='rejected'))return {ready:false};
      return {ready:true};
    }catch{return {ready:false};}finally{this.warming--;}
  }
  private cachedResponse(asset:Asset,range?:string){
    this.expireSnapshot(asset);
    const cache=asset.cached;if(!cache)return;
    let start=0,end=cache.total-1,status=200;
    if(range){const m=/^bytes=(\d*)-(\d*)$/.exec(range);if(!m||!m[1]&&!m[2])return;
      start=m[1]?Number(m[1]):Math.max(0,cache.total-Number(m[2]));
      end=m[1]&&m[2]?Math.min(Number(m[2]),cache.total-1):cache.total-1;status=206;
      if(!m[2])end=Math.min(end,cache.start+cache.body.length-1);
    }
    if(start<cache.start||end<start||end>=cache.start+cache.body.length)return;
    const body=cache.body.subarray(start-cache.start,end-cache.start+1);
    const response=Object.assign(Readable.from([body]),{statusCode:status,headers:{'content-type':cache.type,'content-length':String(body.length),'accept-ranges':'bytes',...(status===206?{'content-range':`bytes ${start}-${end}/${cache.total}`}:{})}});
    return {url:cache.url,response};
  }
  async stream(req:FastifyRequest,reply:FastifyReply,id:string,assetId:string){
    const s=this.current(id);
    if(req.moaProfile&&req.moaProfile!==s.profile)throw fail(403,'session-profile-mismatch');
    const asset=s.assets.get(assetId);if(!asset)throw fail(404,'asset-not-found');
    if(s.active>=8||[...this.sessions.values()].reduce((n,row)=>n+row.active,0)>=32)throw fail(429,'shorts-native-busy');
    if(req.headers.range&&!/^bytes=\d{0,15}-\d{0,15}$/.test(req.headers.range))return reply.code(416).send();
    const abort=new AbortController(),signal=AbortSignal.any([s.abort.signal,abort.signal,AbortSignal.timeout(60_000)]);
    const close=()=>abort.abort();reply.raw.once('close',close);s.active++;s.spare=false;
    let cleaned=false;
    const clean=()=>{if(cleaned)return;cleaned=true;s.active--;reply.raw.off('close',close);};
    try{
      // A slow speculative request must not hold foreground playback for its full timeout.
      if(asset.loading)await new Promise<void>(resolve=>{
        const timer=setTimeout(resolve,250);timer.unref();
        const done=()=>{clearTimeout(timer);resolve();};asset.loading!.then(done,done);
      });
      signal.throwIfAborted();
      const upstream=this.cachedResponse(asset,req.headers.range)||await this.transport(asset.url,{...asset.headers,...(req.headers.range?{Range:req.headers.range}:{})},signal,s.proxy);
      const response=upstream.response,status=response.statusCode??502;
      if(![200,206].includes(status)){this.resolved.delete(s.cacheKey);response.destroy();throw fail(status===416?416:502);}
      const type=String(response.headers['content-type']||'');
      reply.header('Cache-Control','private, no-store').header('X-Content-Type-Options','nosniff');
      response.on('data',(chunk:Buffer)=>{s.bytes+=chunk.length;if(s.bytes>BYTE_LIMIT)this.release(id);});
      if(asset.playlist||/mpegurl/i.test(type)){
        try{
          let size=0;const chunks:Buffer[]=[];
          for await(const chunk of response){size+=chunk.length;if(size>PLAYLIST_LIMIT)throw fail();chunks.push(Buffer.from(chunk));}
          let body=Buffer.concat(chunks).toString('utf8');
          if(/#EXT-X-(?:SESSION-)?KEY:[^\n]*METHOD=(?!NONE)/.test(body))throw fail(422,'shorts-native-unsupported');
          if(asset.master)body=selectTrailerMaster(body,upstream.url,asset.audioHints);
          const playlist=rewritePlaylist(body,upstream.url,url=>this.asset(id,s,{url,headers:asset.headers,playlist:/\.m3u8$/i.test(new URL(url).pathname)}));
          return reply.type('application/vnd.apple.mpegurl').send(playlist);
        }finally{response.destroy();clean();}
      }
      if(!/^(video\/|audio\/|application\/octet-stream)/i.test(type)){response.destroy();throw fail();}
      for(const key of ['content-length','content-range','accept-ranges'] as const)if(response.headers[key])reply.header(key,response.headers[key]);
      response.once('close',clean);
      return reply.code(status).type(asset.playlist?'application/vnd.apple.mpegurl':/^(video|audio)\//.test(type)?type:'application/octet-stream').send(response);
    }catch(error){clean();abort.abort();if(error instanceof ApiFailure)throw error;throw fail();}
  }
  close(){this.closed=true;this.extractor?.close?.();this.resolved.clear();clearInterval(this.sweep);for(const job of this.pending.values())job.abort.abort();for(const id of this.sessions.keys())this.release(id);}
}
