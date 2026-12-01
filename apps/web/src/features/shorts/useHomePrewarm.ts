import { useEffect } from "react";
import type { Profile, Settings } from "@moa/shared";
import { shortsFeedKey, useShortsNative } from "../../api/shorts";
import { useMe } from "../../api/queries";
import { currentProfileId } from "../../lib/api";
import { homePrewarm, allowsHomePrewarm, type PrewarmDevice } from "./home-prewarm";

export function useHomePrewarm(path: string, profile: Profile | undefined, settings: Settings | undefined) {
  const account = useMe().data;
  const allowed = profile && !profile.kids && settings?.shortsEnabled && settings.shortsPlayback === "native" && account?.permissions?.includes("video.watch");
  const cap = useShortsNative(Boolean(path === "/" && allowed && allowsHomePrewarm(navigator)));
  const scope = allowed && account ? JSON.stringify([account.id, shortsFeedKey(settings, false), settings.shortsQuality ?? "auto"]) : null;
  const profileId = profile?.id;
  useEffect(() => {
    let live = true;
    const device = navigator as PrewarmDevice;
    const sync = () => {
      if (!live) return;
      if (!profileId || profileId !== currentProfileId() || !scope || document.visibilityState !== "visible" || !allowsHomePrewarm(device)) return homePrewarm.clear();
      if (path === "/shorts") return homePrewarm.keep(scope);
      if (path === "/" && cap.data?.available && cap.data.homePrewarm) return homePrewarm.start(profileId, scope);
      homePrewarm.clear();
    };
    const clear = () => homePrewarm.clear();
    queueMicrotask(sync);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("pagehide", clear);
    const profileChanged = () => { if (profileId !== currentProfileId()) clear(); };
    window.addEventListener("storage", profileChanged);
    device.connection?.addEventListener?.("change", sync);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("pagehide", clear);
      window.removeEventListener("storage", profileChanged);
      device.connection?.removeEventListener?.("change", sync);
      if (window.location.pathname !== "/shorts") clear();
    };
  }, [path, scope, profileId, cap.data?.available, cap.data?.homePrewarm]);
}
