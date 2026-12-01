import { useCallback, useEffect, useState } from "react";
import { allowsHomePrewarm, type PrewarmDevice } from "./home-prewarm";
import type { NativePool, NativeTicket } from "./shorts-native-pool";

type Heap = { usedJSHeapSize: number; jsHeapSizeLimit: number };
export function allowsStandby(device: PrewarmDevice, tv: boolean, heap?: Heap) {
  return !tv && allowsHomePrewarm(device) && !(heap && heap.jsHeapSizeLimit > 0 && heap.usedJSHeapSize >= .85 * heap.jsHeapSizeLimit);
}
function available() {
  return allowsStandby(navigator, document.documentElement.hasAttribute("data-tv"), (performance as Performance & { memory?: Heap }).memory);
}

export function useNativeStandby(pool: NativePool, current: string | undefined, next: string | undefined, quality: string) {
  const [allowed, setAllowed] = useState(available);
  const [playing, setPlaying] = useState<string>();
  const [preview, setPreview] = useState<{ from: string; quality: string; ticket: NativeTicket }>();
  const cancel = useCallback(() => setPlaying(undefined), []);
  useEffect(() => {
    let pressure = false;
    const check = () => setAllowed(!pressure && available());
    const lowMemory = () => { pressure = true; check(); };
    const observer = new MutationObserver(check);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-tv"] });
    const connection = (navigator as PrewarmDevice).connection;
    connection?.addEventListener("change", check);
    window.addEventListener("memorypressure", lowMemory);
    document.addEventListener("memorypressure", lowMemory);
    return () => {
      observer.disconnect();
      connection?.removeEventListener("change", check);
      window.removeEventListener("memorypressure", lowMemory);
      document.removeEventListener("memorypressure", lowMemory);
    };
  }, []);

  useEffect(() => {
    if (!current) { cancel(); return; }
    if (!allowed || playing !== current || !next || !available()) return;
    const ticket = pool.peek(next);
    if (!ticket) return;
    let live = true, borrowed = false, timer = 0, heapCheck = 0;
    ticket.promise.then(() => {
      if (!live || pool.peek(next) !== ticket || !available()) return;
      borrowed = true;
      setPreview({ from: current, quality, ticket });
      heapCheck = window.setInterval(() => { if (!available()) cancel(); }, 5000);
      timer = window.setTimeout(cancel, pool.remaining(ticket));
      ticket.abort.signal.addEventListener("abort", cancel);
    }, () => {}); // Preparation failures still belong to the existing active path.
    return () => {
      live = false;
      window.clearTimeout(timer);
      window.clearInterval(heapCheck);
      ticket.abort.signal.removeEventListener("abort", cancel);
      if (borrowed) {
        pool.discard(ticket); // already taken by the promoted player's layout effect
        setPreview(undefined);
      }
    };
  }, [pool, current, next, playing, allowed, quality, cancel]);

  const ticket = allowed && playing === current && preview?.from === current && preview?.quality === quality &&
    preview.ticket.key === next && !preview.ticket.dropped ? preview.ticket : undefined;
  return { ticket, started: setPlaying, cancel };
}
