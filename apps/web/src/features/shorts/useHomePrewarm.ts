import { useEffect, useRef } from "react";
import type { Profile, Settings } from "@moa/shared";
import { shortsFeedKey, useShortsNative } from "../../api/shorts";
import { useMe } from "../../api/queries";
import { currentProfileId } from "../../lib/api";
import { homePrewarm, allowsHomePrewarm, type PrewarmDevice } from "./home-prewarm";

// The first Home screen keeps the CPU and the connection; Shorts warms once it has settled,
// or right away when the viewer heads for Shorts.
const SETTLE_MS = 3000;
const isShortsLink = (target: EventTarget | null) => target instanceof Element && !!target.closest('a[href="/shorts"]');

export function useHomePrewarm(path: string, profile: Profile | undefined, settings: Settings | undefined) {
  const account = useMe().data;
  const allowed = profile && !profile.kids && settings?.shortsEnabled && settings.shortsPlayback === "native" && account?.permissions?.includes("video.watch");
  const cap = useShortsNative(Boolean(path === "/" && allowed && allowsHomePrewarm(navigator)));
  const scope = allowed && account ? JSON.stringify([account.id, shortsFeedKey(settings, false), settings.shortsQuality ?? "auto"]) : null;
  const profileId = profile?.id;
  // Once Home has settled or the viewer reached for Shorts, later capability answers start at once.
  const settledRef = useRef(false);
  useEffect(() => {
    let live = true, timer = 0, idle = 0;
    const device = navigator as PrewarmDevice;
    const sync = () => {
      if (!live) return;
      if (!profileId || profileId !== currentProfileId() || !scope || document.visibilityState !== "visible" || !allowsHomePrewarm(device)) return homePrewarm.clear();
      if (path === "/shorts") return homePrewarm.keep(scope);
      if (path === "/" && cap.data?.available && cap.data.homePrewarm) return settledRef.current ? homePrewarm.start(profileId, scope) : undefined;
      homePrewarm.clear();
    };
    const settle = () => { if (!live) return; settledRef.current = true; sync(); };
    const wait = Math.max(0, SETTLE_MS - performance.now());
    if (!settledRef.current) timer = window.setTimeout(() => {
      if (typeof requestIdleCallback === "function") idle = requestIdleCallback(settle, { timeout: 2000 });
      else settle();
    }, wait);
    const intent = (event: Event) => { if (isShortsLink(event.target)) settle(); };
    document.addEventListener("pointerover", intent, true);
    document.addEventListener("focusin", intent, true);
    document.addEventListener("touchstart", intent, { capture: true, passive: true });
    const clear = () => homePrewarm.clear();
    queueMicrotask(sync);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", clear);
    const profileChanged = () => { if (profileId !== currentProfileId()) clear(); };
    window.addEventListener("storage", profileChanged);
    device.connection?.addEventListener?.("change", sync);
    return () => {
      live = false;
      window.clearTimeout(timer);
      if (idle && typeof cancelIdleCallback === "function") cancelIdleCallback(idle);
      document.removeEventListener("pointerover", intent, true);
      document.removeEventListener("focusin", intent, true);
      document.removeEventListener("touchstart", intent, true);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("storage", profileChanged);
      device.connection?.removeEventListener?.("change", sync);
      if (window.location.pathname !== "/shorts") clear();
    };
  }, [path, scope, profileId, cap.data?.available, cap.data?.homePrewarm]);
}
