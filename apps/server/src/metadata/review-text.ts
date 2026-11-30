import { load } from 'cheerio';

export function reviewText(value: unknown, max = 600): string {
  if (typeof value !== 'string') return '';
  const fragment = value.slice(0, 40_000).replace(/<\/?(?:br|p|div|li|blockquote|h[1-6])\b/gi, ' $&');
  const doc = load(fragment, {}, false);
  doc('script, style, template, noscript').remove();
  return doc.root().text()
    .replace(/!?\[([^\]\n]{0,600})\]\(https?:\/\/[^)\s]+\)/gi, '$1')
    .replace(/(\*\*|__|~~)([^\n]{1,600}?)\1/g, '$2')
    .replace(/\s+/g, ' ').trim().slice(0, max).trimEnd();
}

// Neither service guarantees that the review body matches the requested locale.
export function koreanReviewText(text: string): boolean {
  const hangul = text.match(/\p{Script=Hangul}/gu)?.length ?? 0;
  return hangul > 0 && hangul * 3 >= (text.match(/\p{Letter}/gu)?.length ?? 0);
}
