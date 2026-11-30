import { useEffect, useRef, useState, type CompositionEvent, type KeyboardEvent } from "react";

const SETTLE_MS = 500;

/** What is worth searching for: no half-typed Hangul jamo at the end ("거ㅇ"), no stray spaces. */
export function settledQuery(raw: string) {
  return raw.replace(/[ㄱ-ㆎ]+$/u, "").trim().replace(/\s+/g, " ");
}

/**
 * Commits the query once typing pauses, so each source is searched for the finished words rather than every
 * keystroke. One-character queries wait for Enter; an unchanged settled query (e.g. a trailing space) is not resent.
 */
export function useSettledQuery(value: string, committed: string, commit: (query: string) => void) {
  useEffect(() => {
    const query = settledQuery(value);
    if (query === committed || query.length === 1) return;
    const timer = setTimeout(() => commit(query), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [value, committed]); // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * Enter and the one-character "검색" button share one rule: a Hangul syllable still being composed is never
 * submitted. Enter pressed while composing (the IME's own commit key) submits once the composition ends.
 */
export function useSearchSubmit(value: string, committed: string, commit: (query: string) => void) {
  const [composing, setComposing] = useState(false);
  const afterComposition = useRef(false);
  const submit = (raw: string) => { const query = settledQuery(raw); if (query !== committed) commit(query); };
  const query = settledQuery(value);
  // A trailing jamo ("거ㅇ") means the next syllable is still being typed.
  const oneLetter = !composing && query.length === 1 && query === value.trim() && query !== committed ? query : null;
  return {
    oneLetter,
    submitOneLetter: () => { if (oneLetter) commit(oneLetter); },
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
      setComposing(false);
      if (!afterComposition.current) return;
      afterComposition.current = false;
      submit(event.currentTarget.value);
    },
    onEnter: (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) { afterComposition.current = true; return; }
      submit(event.currentTarget.value);
    }
  };
}
