import type { TrailerSearchTitle } from '../metadata/tmdb-trailers.js';
import { ApiFailure } from '../util.js';
import { trailerDetails, trailerListing } from './extractor.js';

const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const commentary = /리뷰|해석|결말|리액션|요약|총정리|분석|몰아보기|패러디|팬메이드|팬무비|가상예고|컨셉|콘셉트|review|reaction|explained|ending|recap|summary|parody|fanmade|fantrailer|fanedit|analysis|breakdown|spoiler|concept/i;
const modifiers = /(?:공식|메인|파이널|첫번째|첫|최종|[1-9]차|한국어|한글|더빙|자막|스페셜|티저)+$/u;
function withoutEditionLabels(part: string) {
  // Keep season ranges intact so a multi-season compilation is still rejected.
  return part.replace(/(?:시즌|season)\s*0*1(?!\d|\s*[-~,/&]\s*\d)|\bs0*1\b|(?<!\d)1\s*(?:시즌|기)/giu, ' ')
    .replace(/(?:19|20)\d{2}년?/g, ' ');
}

function sourceLabel(text: string, channel: string | undefined, publishers: string[]) {
  const label = compact(text).replace(/(?:오리지널|original)$/u, '');
  if (!label) return !compact(text);
  if (/^(?:애니|영화|드라마|시리즈)$/.test(label)) return true;
  // Flat listings can omit the channel. Its localized brand is checked again on the watch result.
  if (channel === undefined && /^\p{L}{1,30}$/u.test(label)) return true;
  return [channel ?? '', ...publishers].some(name => compact(name) === label ||
    name.split(/\s+(?:korea|코리아)(?=\s|$)/iu).some(alias => issuerKey(alias) === label));
}

function matchTitle(target: TrailerSearchTitle, title: string, channel: string | undefined) {
  const text = title.normalize('NFKC').toLowerCase();
  if (commentary.test(compact(text))) return;
  // Match the whole localized name, allowing punctuation and spacing variants inside it.
  const pattern = [...compact(target.title)].join('[^\\p{L}\\p{N}]*');
  const work = new RegExp(pattern,'u').exec(text);
  if (!work) return;
  const prefix = text.slice(0,work.index), rest = text.slice(work.index + work[0].length);
  const outside = prefix + ' ' + rest;
  const years = outside.match(/(?:19|20)\d{2}/g) ?? [];
  if (years.some(year => Number(year) !== target.year)) return;
  const laterEdition = /(?:시즌|season|파트|part)\s*(?:\d|[ivx]+\b|[일이삼사오육칠팔구십]+)|(?:^|[^a-z0-9])s\d+|\d+\s*(?:기|시즌|부작|편모음|화)|\bepisode\s*\d/iu;
  if (laterEdition.test(withoutEditionLabels(outside))) return;
  // Independent uploaders sometimes bracket the localized platform, then give the exact work and year.
  const datedWork = /^\s*\[\p{L}+(?: +\p{L}+){0,2}\]\s*$/u.test(prefix) && /^\s*\(\d{4}\)/u.test(rest);
  if (!datedWork && !sourceLabel(withoutEditionLabels(prefix),channel,target.publishers)) return;

  const marker = /예고편|트레일러|티저/u.exec(rest);
  if (!marker) return;
  const before = withoutEditionLabels(rest.slice(0,marker.index));
  const qualifier = compact(before).replace(modifiers,'');
  if (qualifier && !sourceLabel(qualifier,channel,target.publishers)) {
    // Only the show's own name may extend into a short subtitle, before the first pipe.
    if (target.kind !== 'tv' || !/^[\s:–—-]/u.test(rest)) return;
    const subtitle = before.replace(/^\s*[:–—-]?\s*/u,'')
      .replace(/(?:공식|메인|파이널|최종|스페셜)\s*$/u,'').replace(/\s*[|ㅣ]?\s*$/u,'');
    if (!/^\p{L}+(?:\s+\p{L}+){0,3}$/u.test(subtitle) || subtitle.length > 32
      || /외전|스핀오프|크로스오버|모음|총집합|시리즈|시즌|season|part/i.test(subtitle)) return;
  }
  // Additional pipe-separated labels belong to the channel or describe the trailer itself.
  const tail = withoutEditionLabels(rest.slice(marker.index + marker[0].length));
  for (const segment of tail.split(/[|ㅣ]/u)) {
    const label = compact(segment).replace(/(?:공식|메인|티저|예고편|트레일러|한글|한국어|우리말|자막|더빙|판|재업로드|reupload|hd|4k)/gu,'');
    if (label && !sourceLabel(label,channel,target.publishers)) return;
  }
  return {hasYear:years.length > 0, teaserOnly:rest.includes('티저')};
}

function issuerKey(s: string) {
  return compact(s.replace(/\s+(?:pictures|studios?|productions?|entertainment|films?)$/iu, ''));
}

function matchesPublisher(channel: string, publishers: string[]) {
  const brand = issuerKey(channel.split(/\s+(?:korea|코리아)(?=\s|$)/iu)[0]);
  return brand.length >= 2 && publishers.some(name => issuerKey(name) === brand);
}

function creditedDistributor(description: unknown, channel: string) {
  if (typeof description !== 'string') return false;
  return description.split('\n').some(line => {
    const credit = /^\s*(?:수입(?:\s*[·/및]\s*배급)?|배급(?:사)?|제공)\s*[:：]\s*(.{2,100})\s*$/u.exec(line);
    return credit && compact(credit[1]) === compact(channel);
  });
}

function candidate(target: TrailerSearchTitle, raw: unknown, listing = false) {
  if (!raw || typeof raw !== 'object') return;
  const v = raw as Record<string,unknown>;
  if (typeof v.id !== 'string' || !/^[\w-]{11}$/.test(v.id) || typeof v.title !== 'string') return;
  if (!listing || v.duration != null) {
    if (typeof v.duration !== 'number' || !Number.isFinite(v.duration) || v.duration <= 0 || v.duration > 240) return;
  }
  const channel = typeof v.channel === 'string' ? v.channel : '';
  if ((!listing || channel) && !/korea|[가-힣]/iu.test(channel) && !/한국어|한글|한국자막|우리말더빙/.test(compact(v.title))) return;
  const title = matchTitle(target,v.title,listing && !channel ? undefined : channel);
  if (title) return {id:v.id, issuer:matchesPublisher(channel,target.publishers), ...title};
}

export function shortlist(target: TrailerSearchTitle, rows: unknown[]) {
  const candidates = rows.map(row => candidate(target, row, true)).filter(v => v !== undefined);
  candidates.sort((a,b) => Number(b.issuer) - Number(a.issuer) || Number(a.teaserOnly) - Number(b.teaserOnly));
  return [...new Set(candidates.map(v => v.id))].slice(0,2);
}

export function verifiedTrailer(target: TrailerSearchTitle, id: string, raw: unknown, listing?: unknown): boolean {
  const match = candidate(target, raw);
  if (!match || match.id !== id) return false;
  const v = raw as Record<string,unknown>;
  const listed = listing as Record<string,unknown> | undefined;
  const sameChannel = listed?.id === id && listed.channel === v.channel;
  const followers = v.channel_follower_count ?? (sameChannel ? listed.channel_follower_count : undefined);
  const verified = v.channel_is_verified ?? (sameChannel ? listed.channel_is_verified : undefined);
  if (verified !== true && !match.issuer && !creditedDistributor(v.description, String(v.channel))
    && !(typeof followers === 'number' && Number.isFinite(followers) && followers >= 50_000)) return false;
  if (v.live_status !== 'not_live' || v.age_limit !== 0
    || v.availability !== 'public' || v.has_drm !== false || v._has_drm
    || typeof v.vcodec !== 'string' || !v.vcodec || v.vcodec === 'none') return false;
  const inReleaseWindow = (year: unknown) => year === target.year || year === target.year - 1;
  if (v.release_year != null && !inReleaseWindow(v.release_year)) return false;
  return match.hasYear || v.release_year === target.year
    || (typeof v.upload_date === 'string' && /^\d{8}$/.test(v.upload_date) && inReleaseWindow(Number(v.upload_date.slice(0,4))));
}

export async function searchKoreanTrailer(binary: string, target: TrailerSearchTitle, proxy: string, signal: AbortSignal) {
  const rows = await trailerListing(binary, target.title, proxy, signal);
  for (const id of shortlist(target, rows)) {
    try {
      const details = await trailerDetails(binary, id, proxy, signal);
      const listing = rows.find(row => row && typeof row === 'object' && 'id' in row && row.id === id);
      if (verifiedTrailer(target, id, details, listing)) return id;
    } catch (error) {
      if (!(error instanceof ApiFailure && error.statusCode === 422)) throw error;
    }
  }
}
