/** TMDB language/official flags are ranking hints, not viewer-country availability. */
export function tmdbTrailers(results: unknown) {
  const videos = (Array.isArray(results) ? results : []).filter(v => {
    if (v?.site !== 'YouTube' || typeof v.key !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(v.key)) return false;
    if (['Trailer', 'Teaser'].includes(v.type)) return true;
    // A few publishers file their clearly labelled trailers among clips or featurettes.
    return v.iso_639_1 === 'ko' && v.official === true && ['Clip', 'Featurette'].includes(v.type)
      && typeof v.name === 'string' && /^(?:(?:공식|메인|파이널|티저|한국어|한글|자막|더빙|\d차)\s*)*(?:예고편|티저|트레일러)$/u.test(v.name.trim());
  });
  videos.sort((a,b) => Number(b.iso_639_1 === 'ko') - Number(a.iso_639_1 === 'ko')
    || Number(b.official === true) - Number(a.official === true)
    || Number(b.type === 'Trailer') - Number(a.type === 'Trailer'));
  return {
    trailers: [...new Set<string>(videos.map(v => v.key))].slice(0,5),
    englishFallback: videos.find(v => v.iso_639_1 === 'en' && v.official === true)?.key as string | undefined,
    hasKorean: videos.some(v => v.iso_639_1 === 'ko' && v.official === true),
  };
}

export function trailerCandidates(results: unknown): string[] {
  return tmdbTrailers(results).trailers;
}

export interface TrailerSearchTitle { kind?: 'movie' | 'tv'; title: string; year: number; publishers: string[] }

/** Only the title goes into the search query. Year and issuer names stay local. */
export function trailerSearchTitle(data: any): TrailerSearchTitle | undefined {
  const title = data?.title ?? data?.name;
  const date = data?.release_date || data?.first_air_date;
  if (data?.adult !== false || typeof title !== 'string' || title.length > 120 || !/[가-힣]/u.test(title)
    || !/^[\p{L}\p{M}\p{N} \p{P}]+$/u.test(title) || /[:/]\/|www\.|\p{L}[.．]\p{L}|[@\\/]/iu.test(title)
    || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const publishers = [data.production_companies, data.networks].flatMap(group =>
    Array.isArray(group) ? group.map(row => row?.name).filter((name): name is string => typeof name === 'string' && !!name.trim()) : []);
  return { title, year: Number(date.slice(0,4)), publishers };
}
