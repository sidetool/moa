import {useEffect,useState} from 'react';
import {ChevronDown} from 'lucide-react';
import type {ReviewResponse,ReviewProvider,ReviewItem,ReviewCandidate} from '@moa/shared';
import {useReviewSource} from './review-hooks';
import {Button} from '../../components/ui';
import tmdbLogo from '../../assets/tmdb.svg';
const names={tmdb:'TMDB',anilist:'AniList · 애니'};
const statuses=['ready','select','unconfigured','unlinked','restricted','unavailable'];
export function safeReviewLink(value:unknown):value is string {
  try{const u=new URL(String(value));return typeof value==='string'&&value.length<=2048&&['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&u.hostname.includes('.');}catch{return false;}
}
export function parseReviews(raw:any,mediaId:string,provider:ReviewProvider):ReviewResponse {
  if(!raw||raw.mediaId!==mediaId||raw.provider!==provider||!statuses.includes(raw.status)||typeof raw.query!=='string'||raw.query.length>250||!Array.isArray(raw.items))throw Error('invalid-reviews');
  const items:ReviewItem[]=[],seen=new Set<string>();
  const candidates:ReviewCandidate[]=raw.status==='select'&&Array.isArray(raw.candidates)?raw.candidates.slice(0,5).filter((x:any)=>x&&typeof x.id==='string'&&/^[1-9][0-9]{0,8}$/.test(x.id)&&typeof x.title==='string'&&x.title.length<=200&&typeof x.alternative==='string'&&x.alternative.length<=200&&typeof x.format==='string'&&x.format.length<=30&&(x.year===null||Number.isInteger(x.year))):[];
  if(raw.status==='ready')for(const x of raw.items.slice(0,8)){
    if(!x||!safeReviewLink(x.url)||seen.has(x.url)||!['article','review'].includes(x.kind)||!['title','excerpt','author','date'].every(k=>typeof x[k]==='string'))continue;
    if(provider==='tmdb'&&!/^https:\/\/(?:www\.)?themoviedb\.org\/review\/[a-zA-Z0-9]+$/.test(x.url))continue;
    if(provider==='anilist'&&!/^https:\/\/anilist\.co\/review\/[1-9][0-9]*\/?$/.test(x.url))continue;
    seen.add(x.url);const language=x.language==='ko'||x.language==='en'?x.language:'unknown';
    items.push({url:x.url,title:x.title.slice(0,200),excerpt:x.excerpt.slice(0,600),author:x.author.slice(0,100),date:x.date.slice(0,40),kind:x.kind,language,...(language==='ko'&&x.translated===true?{translated:true}:{})});
  }
  // Preserve provider order within originals, translations and foreign-language excerpts.
  const readingOrder = (item: ReviewItem) => item.language !== 'ko' ? 2 : Number(item.translated === true);
  items.sort((a, b) => readingOrder(a) - readingOrder(b));
  return {mediaId,provider,status:raw.status,query:raw.query,items,candidates};
}
const reviewDate=(value:string)=>{const time=/^\d{4}-\d{2}-\d{2}/.test(value)?new Date(value):null;return time&&!Number.isNaN(time.getTime())?new Intl.DateTimeFormat('ko-KR',{year:'numeric',month:'long',day:'numeric'}).format(time):'';};
const GENERIC_TITLE='사용자 리뷰';
/** The review itself comes first. Never present an untranslated excerpt as Korean: foreign originals and translations carry a small label. */
function ReviewEntry({item}:{item:ReviewItem}){
  const lang=item.language==='unknown'?undefined:item.language,foreign=item.language!=='ko',date=reviewDate(item.date);
  const summary=item.title&&item.title!==GENERIC_TITLE?item.title:'',body=item.excerpt||summary,who=item.author||'이 리뷰';
  const translate=`https://translate.google.com/translate?sl=auto&tl=ko&u=${encodeURIComponent(item.url)}`;
  return <article className="review-entry">
    {summary&&item.excerpt&&<h3 className="review-title" lang={lang}>{summary}</h3>}
    {body&&<p className="review-excerpt" lang={lang}>{body}</p>}
    <footer className="review-meta">
      <span>{[item.kind==='article'&&'블로그 글',item.author,date].filter(Boolean).join(' · ')}</span>
      {item.translated?<span className="review-tag is-translated">번역</span>:foreign&&<span className="review-tag">원문</span>}
      <span className="review-links">
        <a href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`${who} 원문 열기`}>원문 ↗</a>
        {foreign&&<a href={translate} target="_blank" rel="noopener noreferrer" aria-label={`${who} 원문을 Google 번역으로 읽기`}>번역 ↗</a>}
      </span>
    </footer>
  </article>;
}
function ReviewPanel({mediaId}:{mediaId:string}){
  const source=useReviewSource();
  const [open,setOpen]=useState(false),[provider,setProvider]=useState<ReviewProvider>('tmdb'),[retry,setRetry]=useState(0);
  const [selection,setSelection]=useState<string|undefined>();
  const [result,setResult]=useState<ReviewResponse|null>(null),[error,setError]=useState(false);
  useEffect(()=>{
    setResult(null);setError(false);if(!open||!source)return;
    const controller=new AbortController();
    source.request({mediaId,provider,selection},controller.signal).then(x=>parseReviews(x,mediaId,provider)).then(x=>{if(!controller.signal.aborted)setResult(x);}).catch(()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>controller.abort();
  },[source,mediaId,provider,selection,open,retry]);
  if(!source)return null;
  const search=result?.query||'',naver=`https://search.naver.com/search.naver?where=blog&query=${encodeURIComponent(search)}`,daum=`https://search.daum.net/search?w=blog&q=${encodeURIComponent(search)}`;
  return <section className="title-reviews" aria-label="리뷰 모아보기">
    <button className="review-heading" aria-expanded={open} onClick={()=>setOpen(!open)}><span>리뷰 모아보기</span><span className="review-heading-aside">다른 사람들의 감상 <ChevronDown size={18} style={{transform:open?'rotate(180deg)':undefined}}/></span></button>
    {!open&&<p className="review-hint">다른 사람들은 어떻게 봤을까요? 펼치면 리뷰 본문이 바로 보이니 스포일러에 주의해 주세요.</p>}
    {open&&<div className="review-body">
      <div className="review-toolbar"><div className="review-filters" role="group" aria-label="리뷰 출처">{(Object.keys(names) as ReviewProvider[]).map(p=><button key={p} aria-pressed={provider===p} onClick={()=>{if(p===provider)return;setResult(null);setSelection(undefined);setProvider(p);}}>{names[p]}</button>)}</div><Button variant="ghost" onClick={()=>setRetry(x=>x+1)}>다시 확인</Button></div>
      {provider==='anilist'&&selection&&<Button variant="ghost" onClick={()=>{setResult(null);setSelection(undefined);}}>작품 다시 선택</Button>}
      <div aria-live="polite">{error?<p role="alert">리뷰를 불러오지 못했어요. 다시 확인해 주세요.</p>:!result?<p>리뷰를 찾고 있어요…</p>:result.status==='restricted'?<p>이 프로필에서는 외부 리뷰를 표시하지 않아요.</p>:<>
        {result.status==='unconfigured'&&<p className="review-empty">MOA의 TMDB 메타데이터 연결을 설정하면 리뷰를 볼 수 있어요. AniList는 키 없이 사용할 수 있어요.</p>}
        {result.status==='select'&&<div className="review-candidates"><p>같은 작품인지 제목·시즌·연도를 확인해 주세요.</p>{result.candidates.length?result.candidates.map(c=><button key={c.id} onClick={()=>{setResult(null);if(c.id===selection)setRetry(x=>x+1);else setSelection(c.id);}}><strong>{c.title}</strong><span>{[c.alternative,c.year,c.format].filter(Boolean).join(' · ')}</span></button>):<p>일치하는 애니 후보를 찾지 못했어요. 메타데이터의 원제를 확인해 주세요.</p>}</div>}
        {result.status==='unlinked'&&<p>작품의 메타데이터를 연결하면 사용자 리뷰를 볼 수 있어요.</p>}
        {result.status==='unavailable'&&<p>지금은 리뷰를 가져올 수 없어요. 잠시 후 다시 확인해 주세요.</p>}
        {result.status==='ready'&&!result.items.length&&<p>이 출처에서 찾은 리뷰가 없어요. 다른 출처도 확인해 보세요.</p>}
        {result.items.some(x=>x.translated)&&<p className="review-hint">‘번역’ 표시는 외국어 리뷰 일부를 자동 번역한 글이에요.</p>}
        <div className="review-list">{result.items.map(x=><ReviewEntry key={`${provider}:${x.url}`} item={x}/>)}</div>
        {search&&<div className="review-search-links"><a href={naver} target="_blank" rel="noopener noreferrer">네이버에서 한국어 리뷰 검색 ↗</a><a href={daum} target="_blank" rel="noopener noreferrer">다음에서 검색 ↗</a></div>}
      </>}</div>
      {provider==='tmdb'&&<footer className="review-attribution"><img src={tmdbLogo} alt="TMDB" width="64"/><span>This product uses the TMDB API but is not endorsed or certified by TMDB.</span></footer>}
      {provider==='anilist'&&<footer className="review-attribution">리뷰 제공: <a href="https://anilist.co" target="_blank" rel="noopener noreferrer">AniList ↗</a></footer>}
    </div>}
  </section>;
}
export function TitleReviews({mediaId}:{mediaId:string}){
  const source=useReviewSource();
  return source?<ReviewPanel key={`${mediaId}:${source.id}`} mediaId={mediaId}/>:null;
}
