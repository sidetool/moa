import { useEffect, useId, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { ContinueActions, type ContinueAction } from "../features/catalog/ContinueActions";
import { Info, Play } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { MediaCard } from "@moa/shared";
import { Artwork } from "./Artwork";
import { currentProfileId } from "../lib/api";
import { StaleResumeScene, cachedResumeScene, loadResumeScene } from "../lib/resume-scene-cache";
import { sceneSessionState, subscribeResumeScenes } from "../player/playback/resume-scene";
import { ProgressBar, Skeleton } from "./ui";
import { TYPE_LABEL, cx } from "../lib/format";
import { foreignLang, resumeTarget, seasonInfo } from "../features/catalog/card-meta";
import { cardState } from "../features/title/card-preview";

function metaLine(card: MediaCard) {
  return [card.rating ? `★ ${card.rating.toFixed(1)}` : null, card.year, TYPE_LABEL[card.type], card.episodeCount && card.type !== "movie" ? `${card.episodeCount}화` : null].filter(Boolean).join(" · ");
}

export function PosterCard({ card, eager, identity, showUnseen }: { card: MediaCard; eager?: boolean; identity?: string; showUnseen?: boolean }) {
  const lang = foreignLang(card), season = seasonInfo(card);
  const description = useId();
  const savedEdition = card.watchlistMediaId ? `?savedEdition=${encodeURIComponent(card.watchlistMediaId)}` : "";
  const unseen = showUnseen && card.unseenEpisodeCount ? `안 본 회차 ${card.unseenEpisodeCount}개` : undefined;
  return (
    <Link to={`/title/${encodeURIComponent(card.resumeMediaId ?? card.id)}${savedEdition}`} state={cardState(card)} data-detail-intent={card.episodePreview ? undefined : card.resumeMediaId ?? card.id} data-remote-id={identity} className="card poster-card" aria-label={card.title} aria-describedby={unseen ? description : undefined}>
      <div className="card-frame">
        <Artwork src={card.poster} fallbackSrc={card.backdrop} title={card.title} ratio="poster" width={342} eager={eager} />
        {(card.badge || (card.sourceCount || 0) > 1) && <span className="card-badge">{card.badge || `소스 ${card.sourceCount}개`}</span>}
        {lang && <span className="card-lang" title="해외 소스">{lang.toUpperCase()}</span>}
        {card.progress && <ProgressBar ratio={card.progress.ratio} className="card-progress" />}
        <div className="card-hover" aria-hidden="true">
          <span className="card-hover-meta">{metaLine(card)}</span>
        </div>
      </div>
      <span className="card-title">{card.title}</span>
      {unseen && <span id={description} className="card-season">{unseen}</span>}
      {/* Subtitled is the default; only dubs are called out. */}
      {(season || card.audio === "dub") && <span className="card-season">{[season?.label, card.audio === "dub" && "더빙"].filter(Boolean).join(" · ")}</span>}
    </Link>
  );
}

/** TOP 10 card: an outlined rank numeral tucked behind the poster. */
export function RankCard({ card, rank, eager }: { card: MediaCard; rank: number; eager?: boolean }) {
  return (
    <Link to={`/title/${encodeURIComponent(card.id)}`} state={cardState(card)} data-detail-intent={card.episodePreview ? undefined : card.id} className="card rank-card" aria-label={`${rank}위 ${card.title}`}>
      <span className="rank-num" aria-hidden="true">{rank}</span>
      <div className="card-frame">
        <Artwork src={card.poster} fallbackSrc={card.backdrop} title={card.title} ratio="poster" width={342} eager={eager} />
        {(card.sourceCount || 0) > 1 && <span className="card-badge">소스 {card.sourceCount}개</span>}
      </div>
      <span className="card-title" title={card.title}>{card.title}</span>
    </Link>
  );
}

function ResumeArtwork({ sceneKey, path, profile, card, anchor, eager }: { sceneKey: string; path: string; profile: string; card: MediaCard; anchor: RefObject<HTMLAnchorElement | null>; eager?: boolean }) {
  // A scene already read in this session shows at once; otherwise the title art holds the slot until it arrives.
  const [ready] = useState(() => cachedResumeScene(sceneKey));
  const [image, setImage] = useState<string | null | undefined>(ready);
  useEffect(() => {
    if (ready) return;
    let alive = true, retried = false;
    // A card still on screen reads its own scene again once when an unrelated change dropped the read.
    const load = (): Promise<void> => loadResumeScene(sceneKey, path, profile).then(url => { if (alive) setImage(url); }, error => {
      if (!alive) return;
      if (error instanceof StaleResumeScene && !retried && currentProfileId() === profile && sceneSessionState() === "current") { retried = true; return load(); }
      setImage(null);
    });
    // Scene reads need the profile header, so they cannot use native image laziness. A row clips its
    // off-screen cards, so observe against the row track and start about two cards ahead of a swipe.
    const node = anchor.current;
    const track = node?.closest<HTMLElement>(".row-track");
    const ahead = node ? Math.round(node.offsetWidth * 2) : 0;
    const observer = typeof IntersectionObserver === "function" && node ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load(); }
    }, track ? { root: track, rootMargin: `0px ${ahead}px` } : undefined) : undefined;
    if (observer && anchor.current) observer.observe(anchor.current);
    else void load();
    return () => { alive = false; observer?.disconnect(); };
  }, [ready, sceneKey, path, profile, anchor]);
  if (ready) return <Artwork instant src={ready} fallbackSrc={[card.backdrop, card.poster]} title={card.title} ratio="landscape" width={640} eager={eager} />;
  return <Artwork src={card.backdrop} fallbackSrc={card.poster} overlaySrc={image ?? undefined} title={card.title} ratio="landscape" width={640} eager={eager} />;
}

/** 16:9 card for "continue watching": one tap resumes, or starts the next episode after a finished one. */
export function LandscapeCard({ card, eager, resumeAccountId, showResumeScene = true, onContinueAction }: { card: MediaCard; onContinueAction?: ContinueAction; eager?: boolean; resumeAccountId?: string; showResumeScene?: boolean }) {
  const target = card.resume;
  const scene = showResumeScene && target?.kind === "resume" && target.updatedAt && target.position >= 1 ? target.sceneUrl : undefined;
  const profile = useSyncExternalStore(subscribeResumeScenes, () => scene && resumeAccountId && sceneSessionState() === 'current' ? currentProfileId() : null);
  const anchor = useRef<HTMLAnchorElement>(null);
  const navigate = useNavigate();
  const resume = resumeTarget(card);
  const action = resume?.kind === "next" ? "다음 회차 보기" : resume ? "이어보기" : "";
  return (
    <div className={cx("card landscape-card", card.badge === "LIVE" && "live-card")}>
      <Link ref={anchor} data-detail-intent={resume || card.episodePreview ? undefined : card.id} to={resume?.path ?? `/title/${encodeURIComponent(card.id)}`} state={resume ? undefined : cardState(card)} className="card-frame" aria-label={[card.title, resume?.label, action].filter(Boolean).join(" · ")}>
        {scene && profile && resumeAccountId
          ? <ResumeArtwork key={JSON.stringify([resumeAccountId, profile, target?.episodeId, target?.updatedAt, target?.position, scene])} sceneKey={JSON.stringify([resumeAccountId, profile, target?.episodeId, target?.updatedAt, target?.position, scene])} path={scene} profile={profile} card={card} anchor={anchor} eager={eager} />
          : <Artwork src={card.backdrop} fallbackSrc={card.poster} labelFallback={showResumeScene || !card.backdrop} title={card.title} ratio="landscape" width={640} eager={eager} />}
        {card.badge === "LIVE" && <span className="card-badge">LIVE</span>}
        <span className="card-play" aria-hidden="true"><Play size={22} fill="currentColor" /></span>
        {/* The server sends progress only for real unfinished viewing, never for an unseen next episode. */}
        {card.progress && <ProgressBar ratio={card.progress.ratio} className="card-progress" />}
      </Link>
      <div className="landscape-meta">
        <div>
          <span className="card-title">{card.title}</span>
          {resume && <span className="card-sub">{resume.label}</span>}
        </div>
        {onContinueAction ? <ContinueActions card={card} onAction={onContinueAction} /> : <button className="icon-btn icon-btn-s" data-remote-secondary data-detail-intent={card.episodePreview ? undefined : card.id} aria-label={`${card.title} 상세 정보`} title="상세 정보" onClick={() => navigate(`/title/${encodeURIComponent(card.id)}`, { state: cardState(card) })}>
          <Info size={18} />
        </button>}
      </div>
    </div>
  );
}

export function CardSkeleton({ layout }: { layout: "poster" | "landscape" }) {
  return (
    <div className={cx("card", layout === "poster" ? "poster-card" : "landscape-card")} aria-hidden="true">
      <Skeleton className={cx("art", layout === "poster" ? "art-poster" : "art-landscape")} />
      <Skeleton className="sk-text" style={{ width: "70%", marginTop: 10 }} />
    </div>
  );
}
