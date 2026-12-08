import type { TrailerSearchTitle } from '../metadata/tmdb-trailers.js';
import { ApiFailure } from '../util.js';
import { trailerDetails, trailerListing } from './extractor.js';

const compact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const commentary = /리뷰|해석|결말|리액션|요약|총정리|분석|몰아보기|패러디|팬메이드|팬무비|가상예고|컨셉|콘셉트|review|reaction|explained|ending|recap|summary|parody|fanmade|fantrailer|fanedit|analysis|breakdown|spoiler|concept/i;
const marker = /^(?:공식|메인|파이널|첫번째|첫|최종|[1-9]차|한국어|한글|더빙|자막|스페셜|티저)*(?:예고편|트레일러|티저)/;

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

function candidate(target: TrailerSearchTitle, raw: unknown) {
  if (!raw || typeof raw !== 'object') return;
  const v = raw as Record<string,unknown>;
  if (typeof v.id !== 'string' || !/^[\w-]{11}$/.test(v.id) || typeof v.title !== 'string'
    || typeof v.channel !== 'string' || typeof v.duration !== 'number' || !Number.isFinite(v.duration)
    || v.duration <= 0 || v.duration > 240) return;
  const text = compact(v.title), name = compact(target.title);
  if (!text.startsWith(name) || commentary.test(text) || commentary.test(compact(v.channel))) return;
  if (!/korea|[가-힣]/iu.test(v.channel) && !/한국어|한글자막|한국자막|우리말더빙/.test(text)) return;
  const rest = text.slice(name.length);
  const years = rest.match(/(?:19|20)\d{2}/g) ?? [];
  if (years.some(year => Number(year) !== target.year)) return;
  const label = rest.replace(/^(?:19|20)\d{2}년?/, '');
  if (!marker.test(label) || /시즌\d|season\d|파트\d|part\d|\d기|\d부작|\d편모음/.test(label)) return;
  return { id:v.id, issuer:matchesPublisher(v.channel, target.publishers), hasYear:years.length > 0, teaserOnly:text.includes('티저') };
}

export function shortlist(target: TrailerSearchTitle, rows: unknown[]) {
  const candidates = rows.map(row => candidate(target, row)).filter(v => v !== undefined);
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
