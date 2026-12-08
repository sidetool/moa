import type { QueryClient } from '@tanstack/react-query';
import type { createBrowserRouter } from 'react-router-dom';
import { claimDetail, prepareDetail, releaseDetail } from '../../api/detail-intent';
import { currentProfileId } from '../../lib/api';

type Connection = EventTarget & { saveData?: boolean; effectiveType?: string };
type Signal = 'mouse' | 'remote' | 'touch';
const cardAt = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>('[data-detail-intent]') : null;

export function installDetailIntent(client: QueryClient, router: ReturnType<typeof createBrowserRouter>) {
  let candidate: { el: HTMLElement; id: string; profile: string; kind: Signal; x: number; y: number; pointer: number } | undefined;
  let timer = 0, releaseTimer = 0;
  let locationKey = router.state.location.key;
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  function enabled() {
    return !document.hidden && navigator.onLine !== false && !connection?.saveData &&
      !['slow-2g', '2g'].includes(connection?.effectiveType ?? '') &&
      !/^\/(watch|play|shorts)(\/|$)/.test(location.pathname) && !document.pictureInPictureElement &&
      ![...document.querySelectorAll('video,audio')].some(el => el instanceof HTMLMediaElement && !el.paused && !el.ended);
  }
  function reset() {
    window.clearTimeout(timer);
    window.clearTimeout(releaseTimer);
    observer.disconnect();
    candidate = undefined;
  }
  function cancel() { reset(); releaseDetail(); }
  const observer = new MutationObserver(() => {
    if (candidate && (!candidate.el.isConnected || candidate.el.dataset.detailIntent !== candidate.id)) cancel();
  });
  function consider(el: HTMLElement, kind: Signal, x = 0, y = 0, pointer = -1) {
    const id = el.dataset.detailIntent;
    if (candidate?.el === el && candidate.id === id && candidate.kind === kind) return;
    reset();
    releaseDetail(true);
    const profile = currentProfileId();
    if (!id || !profile || !enabled()) return;
    candidate = { el, id, profile, kind, x, y, pointer };
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-detail-intent'] });
    timer = window.setTimeout(() => {
      if (!candidate || currentProfileId() !== profile || !enabled() || !el.isConnected || el.dataset.detailIntent !== id) return cancel();
      if (kind === 'remote') {
        const rect = el.getBoundingClientRect();
        if (document.activeElement !== el || rect.bottom <= 0 || rect.top >= innerHeight || rect.right <= 0 || rect.left >= innerWidth) return cancel();
      } else if (cardAt(document.elementFromPoint(candidate.x, candidate.y)) !== el) return cancel();
      prepareDetail(client, id, profile);
    }, kind === 'mouse' ? 180 : kind === 'remote' ? 300 : 50);
  }
  function move(event: PointerEvent) {
    if (event.pointerType === 'touch') {
      if (candidate?.kind === 'touch' && candidate.pointer === event.pointerId &&
          Math.hypot(event.clientX - candidate.x, event.clientY - candidate.y) > 8) cancel();
      return;
    }
    const el = cardAt(event.target);
    if (event.pointerType === 'mouse' && !event.buttons && el && !document.documentElement.hasAttribute('data-tv')) {
      consider(el, 'mouse', event.clientX, event.clientY);
      if (candidate?.el === el) { candidate.x = event.clientX; candidate.y = event.clientY; }
    }
  }
  function down(event: PointerEvent) {
    const el = cardAt(event.target);
    if (!event.isPrimary || !el || event.button !== 0) return cancel();
    if (event.pointerType === 'touch') consider(el, 'touch', event.clientX, event.clientY, event.pointerId);
  }
  function up(event: PointerEvent) {
    if (candidate?.kind === 'touch' && candidate.pointer === event.pointerId) {
      // Implicit touch capture releases before click. Keep the same request across that boundary.
      window.clearTimeout(timer);
      releaseTimer = window.setTimeout(cancel, 400);
    }
  }
  function remote(event: Event) { const el = cardAt(event.target); if (el) consider(el, 'remote'); }
  function out(event: PointerEvent | FocusEvent) {
    if (candidate && (candidate.kind === 'mouse' && event.type === 'pointerout' || candidate.kind === 'remote' && event.type === 'focusout') &&
        cardAt(event.target) === candidate.el && cardAt(event.relatedTarget) !== candidate.el) cancel();
  }
  function clicked(event: MouseEvent) {
    const id = cardAt(event.target)?.dataset.detailIntent;
    if (id && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && !event.button) claimDetail(id);
    cancel();
  }
  function scroll() { if (candidate?.kind !== 'remote') cancel(); }
  const unsubscribe = router.subscribe(({ location }) => {
    if (location.key === locationKey) return;
    locationKey = location.key;
    const dest = /^\/title\/([^/]+)\/?$/.exec(location.pathname);
    reset();
    if (dest) {
      try { if (claimDetail(decodeURIComponent(dest[1]))) return; } catch { /* Malformed incoming path. */ }
    }
    releaseDetail(true);
  });
  const listeners = new AbortController();
  const options = { capture: true, passive: true, signal: listeners.signal };
  document.addEventListener('pointermove', move, options);
  document.addEventListener('pointerdown', down, options);
  document.addEventListener('pointerup', up, options);
  document.addEventListener('pointercancel', cancel, options);
  document.addEventListener('pointerout', out, options);
  document.addEventListener('focusout', out, options);
  document.addEventListener('click', clicked, options);
  document.addEventListener('moa:directional-focus', remote, options);
  document.addEventListener('scroll', scroll, options);
  document.addEventListener('wheel', cancel, options);
  document.addEventListener('visibilitychange', cancel, options);
  document.addEventListener('play', cancel, options);
  window.addEventListener('pagehide', cancel, options);
  window.addEventListener('offline', cancel, options);
  window.addEventListener('storage', e => { if (e.key === 'moa.profile' || !e.key) cancel(); }, options);
  connection?.addEventListener?.('change', cancel, options);
  return () => { listeners.abort(); unsubscribe(); reset(); releaseDetail(true); };
}
