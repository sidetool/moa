import { EpisodeRefreshButton, useEpisodeRefresh } from '../features/title/EpisodeRefresh';
import { TitleOverview } from '../features/title/TitleOverview';
import { EpisodeActions } from '../features/title/EpisodeActions';
import { TitleReviews } from '../features/title/TitleReviews';
import { TitleSources } from '../features/title/TitleSources';
import { InlinePlugins } from '../features/plugins/WebsitePlugins';
import { ArrowDownUp, ArrowLeft, Check, CircleAlert, Clapperboard, Play, Plus, RotateCcw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import type { DownloadBatchResult, DownloadQuality, Episode, MediaDetail } from "@moa/shared";
import { useGroupWatchlist, useMe, useMedia, useWatchlistChange, watchlistFailureText } from "../api/queries";
import { jobsByEpisode, useDownloadStatus } from "../api/downloads";
import { useOneTapDownload } from "../features/title/ServerSave";
import { BatchDownload, BatchDownloadResultLine, DownloadStatusLine, EpisodeDownloadButton, MovieDownloadButton, type DownloadEntry } from "../features/title/ServerSave";
import { Artwork, TitleLogo } from "../components/Artwork";
import { MetaLine } from "../features/catalog/Hero";
import { MetadataCredit, PeopleRow, SimilarRow } from "../features/title/TitleExtras";
import { TrailerDialog } from "../features/title/TrailerDialog";
import { trailerKeys } from "../lib/youtube";
import { Button, ButtonLink, EmptyState, ProgressBar, Skeleton, Spinner } from "../components/ui";
import { cardEpisodes, previewDetail, type TitleLinkState } from "../features/title/card-preview";
import { ApiError, currentProfileId } from "../lib/api";
import { foreignCode, foreignLang, langLabel, seasonInfo, type SeasonInfo } from "../features/catalog/card-meta";
import { useFranchise, type FranchiseSeason } from "../features/catalog/franchise";
import { useDevicePrefs } from "../lib/device-prefs";
import { SeasonPicker, type SeasonChoice } from "../features/title/SeasonPicker";
import { TYPE_LABEL, cx, fileSize, humanDuration, episodeTitle } from "../lib/format";

type ServerSaves = { entry: (episodeId: string) => DownloadEntry; start: (episodeId: string) => void; quality?: DownloadQuality };

const watchPath = (episodeId: string, position?: number) =>
  `/watch/${encodeURIComponent(episodeId)}${position !== undefined ? `?t=${Math.floor(position)}` : ""}`;

function EpisodeItem({ episode, highlight, save, status, actions }: { episode: Episode; highlight?: boolean; save?: React.ReactNode; status?: React.ReactNode; actions?: React.ReactNode }) {
  const progress = episode.progress;
  const ratio = progress ? progress.position / Math.max(1, progress.duration) : 0;
  return (
    <li data-episode={episode.id} className={cx(Boolean(save || actions) && "has-tail", Boolean(save) && "has-save", Boolean(save && actions) && "has-two")}>
      <Link to={watchPath(episode.id)} className={cx("episode", progress?.completed && "is-watched", highlight && "is-highlight")}>
        <span className="episode-number">{episode.number}</span>
        <span className="episode-thumb">
          <Artwork src={episode.thumb} title={episode.title} ratio="landscape" width={400} labelFallback={false} />
          <span className="episode-play" aria-hidden="true"><Play size={20} fill="currentColor" /></span>
          {progress && !progress.completed && <ProgressBar ratio={ratio} className="card-progress" />}
        </span>
        <span className="episode-body">
          <span className="episode-title">
            <b>{episode.name ? <><span className="episode-no">{episode.number}화 · </span>{episode.name}</> : episodeTitle(episode.title)}</b>
            {episode.duration ? <small>{humanDuration(episode.duration)}</small> : null}
            {progress?.completed && <Check size={16} className="episode-check" aria-label="시청 완료" />}
          </span>
          {status}
          {episode.overview && <span className="episode-overview">{episode.overview}</span>}
        </span>
      </Link>
      {(save || actions) && <span className="episode-tail">{save}{actions}</span>}
    </li>
  );
}

const RANGE = 50;

const episodeSkeletons = <div className="episode-skeletons" aria-hidden="true">{Array.from({ length: 4 }, (_, i) => <div key={i} className="sk-episode"><Skeleton className="sk-episode-thumb" /><div><Skeleton className="sk-text" /><Skeleton className="sk-text sk-short" /></div></div>)}</div>;

/** `partial`: only the card's few episodes are known. The same list stays mounted when the whole title
 *  arrives, so a focused episode keeps focus and stays where it was on screen. */
function Episodes({ media, saves, partial }: { media: MediaDetail; saves?: ServerSaves; partial?: boolean }) {
  const refresh = useEpisodeRefresh(media.id);
  const canRefresh = media.badge !== "LIVE";
  const target = media.playTarget?.episodeId;
  const navigate = useNavigate();
  const location = useLocation();
  const switched = location.state as TitleLinkState | null;
  const initialSeason = useMemo(() =>
    (switched?.season !== undefined && media.seasons.some(season => season.number === switched.season) ? switched.season : undefined)
    ?? media.seasons.find(season => season.episodes.some(episode => episode.id === target))?.number ?? media.seasons[0]?.number,
  [media, target]); // eslint-disable-line react-hooks/exhaustive-deps
  const [seasonNumber, setSeasonNumber] = useState(initialSeason);
  const [descending, setDescending] = useState(false);
  const season = media.seasons.find(item => item.number === seasonNumber) ?? media.seasons[0];
  const episodes = season?.episodes ?? [];
  const long = episodes.length > RANGE;
  const targetIndex = Math.max(0, episodes.findIndex(episode => episode.id === target));
  const rangeCount = Math.ceil(episodes.length / RANGE);
  const [selectedRange, setRange] = useState(Math.floor(targetIndex / RANGE));
  // The whole list arriving opens on the target's range in the same render, so it is on screen to anchor.
  const [wasPartial, setWasPartial] = useState(partial);
  if (wasPartial !== partial) { setWasPartial(partial); setRange(Math.floor(targetIndex / RANGE)); }
  // A refresh of the current source can remove the selected page.
  const range = Math.min(selectedRange, Math.max(0, rangeCount - 1));
  if (selectedRange !== range) setRange(range);
  const [jump, setJump] = useState("");
  // A number this list doesn't have stays in the box with a short note, instead of doing nothing.
  const [missing, setMissing] = useState<string | null>(null);
  const jumpNote = useId();
  const [highlight, setHighlight] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<DownloadBatchResult | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const section = useRef<HTMLElement>(null);
  const franchise = useFranchise(media.id, useDevicePrefs().seasonSwitcher);

  // Switching seasons opens another title; land on its episode list, not the top of the page.
  useEffect(() => { setBatchResult(null); if (switched?.episodes) section.current?.scrollIntoView({ block: "start" }); }, [media.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setRange(Math.floor(Math.max(0, episodes.findIndex(episode => episode.id === target)) / RANGE)); setBatchResult(null); setMissing(null); }, [seasonNumber]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the focused (else the target) episode where it was when the full list replaces the preview.
  const anchor = useRef<{ id: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const items = list.current;
    if (!items) return;
    const held = anchor.current;
    if (held && !partial) {
      anchor.current = null;
      const row = items.querySelector<HTMLElement>(`[data-episode="${CSS.escape(held.id)}"]`);
      if (row) window.scrollBy(0, row.getBoundingClientRect().top + window.scrollY - held.top);
      return;
    }
    if (!partial) return;
    const focused = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-episode]");
    const row = focused && items.contains(focused) ? focused : target ? items.querySelector<HTMLElement>(`[data-episode="${CSS.escape(target)}"]`) : null;
    anchor.current = row ? { id: row.dataset.episode!, top: row.getBoundingClientRect().top + window.scrollY } : null;
  });

  if (!season && !partial && (!canRefresh || media.provider.kind === "local")) return null;
  // Newest-first also flips the ranges: 1–49 · 50–99 becomes 50–99 · 1–49 and starts at the newest.
  const ranges = Array.from({ length: rangeCount }, (_, i) => descending ? rangeCount - 1 - i : i);
  const slice = long ? episodes.slice(range * RANGE, range * RANGE + RANGE) : episodes;
  const shown = descending ? [...slice].reverse() : slice;

  const goTo = (event: React.FormEvent) => {
    event.preventDefault();
    if (!jump) return;
    const number = Number(jump);
    const index = episodes.findIndex(episode => episode.number === number);
    if (index < 0) {
      const numbers = episodes.map(episode => episode.number);
      setMissing(`${number}화는 없어요 · ${Math.min(...numbers)}–${Math.max(...numbers)}화`);
      return;
    }
    setMissing(null);
    setRange(Math.floor(index / RANGE));
    setHighlight(episodes[index].id);
    setJump("");
    requestAnimationFrame(() => list.current?.querySelector(`[data-episode="${CSS.escape(episodes[index].id)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
  };

  const regular = franchise.data?.seasons ?? [];
  const choices: (SeasonChoice & { season?: FranchiseSeason })[] = !season ? [] : regular.length > 1
    ? regular.map(item => {
      const here = item.mediaId === media.id && (item.seasonNumber === undefined || item.seasonNumber === season.number);
      const code = foreignCode(item.provider.lang);
      return { key: item.key, label: item.label, count: here ? episodes.length : item.episodeCount, current: here, season: item,
        note: item.provider.id !== media.provider.id ? `${item.provider.name}${code ? ` · ${code.toUpperCase()}` : ""}` : undefined };
    })
    : media.seasons.length > 1
      ? media.seasons.map(item => ({ key: `n${item.number}`, label: item.title, count: item.episodes.length, current: item.number === season.number }))
      : [{ key: "only", label: seasonInfo(media)?.label ?? season.title, current: true }];
  // Season-wide marks only touch the season in the picker; name it as the picker does.
  const seasonScope = `${choices.find(choice => choice.current)?.label || season?.title || "이 시즌"} 전체`;
  const pick = (choice: SeasonChoice & { season?: FranchiseSeason }) => {
    const next = choice.season;
    if (!next) return setSeasonNumber(Number(choice.key.slice(1)));
    if (next.mediaId === media.id) { if (next.seasonNumber !== undefined) setSeasonNumber(next.seasonNumber); return; }
    navigate(`/title/${encodeURIComponent(next.mediaId)}`, { replace: true, state: { episodes: true, season: next.seasonNumber } });
  };

  return (
    <section className="episodes" aria-labelledby="episodes-title" aria-busy={partial || undefined} ref={section}>
      <header className="episodes-head">
        <h2 id="episodes-title">회차</h2>
        {partial ? <p className="episodes-loading" role="status"><Spinner size={14} />전체 회차를 불러오는 중</p> : <div className="episodes-tools">
          {long && (
            <form className="episode-jump" onSubmit={goTo}>
              <input inputMode="numeric" pattern="[0-9]*" value={jump} placeholder="회차 번호" aria-label="회차 번호로 이동" aria-invalid={missing ? true : undefined} aria-describedby={missing ? jumpNote : undefined}
                onChange={event => { setJump(event.target.value.replace(/\D/g, "")); setMissing(null); }} />
            </form>
          )}
          <div className="episode-order-actions">
            {canRefresh && <EpisodeRefreshButton state={refresh.state} onRefresh={refresh.run} />}
            {episodes.length > 1 && <button className="icon-btn" aria-label={descending ? "1화부터 보기" : "최신화부터 보기"} title={descending ? "1화부터" : "최신화부터"} onClick={() => { const next = !descending; setDescending(next); if (long) setRange(next ? rangeCount - 1 : 0); }}><ArrowDownUp size={18} /></button>}
          </div>
          {saves && season && episodes.length > 1 && (
            // Only this title's shown season; without season splits the server takes the whole title.
            <BatchDownload key={`${media.id}:${season.number}`} mediaId={media.id} season={media.seasons.length > 1 ? season.number : undefined}
              label={media.seasons.length > 1 ? `${season.title} 전체` : "전체 회차"} quality={saves.quality} onDone={setBatchResult} />
          )}
          <SeasonPicker choices={choices} count={episodes.length} onPick={pick} />
        </div>}
      </header>
      {long && missing && <p id={jumpNote} className="episode-jump-note" role="status">{missing}</p>}
      {refresh.error && <p role="alert" className="settings-error">{refresh.error}</p>}
      {!episodes.length && (partial ? episodeSkeletons : canRefresh && <p className="settings-hint">아직 제공된 회차가 없습니다.</p>)}
      {saves && batchResult && <BatchDownloadResultLine result={batchResult} />}
      {long && (
        <div className="range-tabs no-scrollbar" role="tablist" aria-label="회차 구간">
          {ranges.map(i => {
            const first = episodes[i * RANGE]?.number;
            const last = episodes[Math.min(episodes.length, (i + 1) * RANGE) - 1]?.number;
            return <button key={i} role="tab" aria-selected={i === range} className={cx("chip", i === range && "is-active")} onClick={() => setRange(i)}>{descending ? `${last}–${first}` : `${first}–${last}`}</button>;
          })}
        </div>
      )}
      <ol className="episode-list" ref={list}>
        {shown.map(episode => <EpisodeItem key={episode.id} episode={episode} highlight={episode.id === highlight}
          save={saves && <EpisodeDownloadButton entry={saves.entry(episode.id)} title={episode.name ? `${episode.number}화 ${episode.name}` : episodeTitle(episode.title)} onStart={() => saves.start(episode.id)} />}
          status={saves && <DownloadStatusLine entry={saves.entry(episode.id)} />}
          actions={!partial && season && media.badge !== "LIVE" && <EpisodeActions mediaId={media.id} episode={episode} season={season.number} seasonEpisodes={episodes}
            seasonLabel={seasonScope} />} />)}
      </ol>
    </section>
  );
}

function TitleSkeleton({ back }: { back: React.ReactNode }) {
  return (
    <div className="title-page title-skeleton" aria-busy="true" aria-label="작품 정보를 불러오는 중">
      <section className="title-hero">
        <div className="title-backdrop"><Skeleton className="sk-backdrop" /></div>
        {back}
        <div className="title-hero-copy" aria-hidden="true">
          <Skeleton className="sk-text sk-kicker" />
          <Skeleton className="sk-title" />
          <Skeleton className="sk-text sk-meta" />
          <div className="hero-actions"><Skeleton className="sk-btn sk-btn-primary" /><Skeleton className="sk-btn" /></div>
          <div className="sk-lines"><Skeleton className="sk-text" /><Skeleton className="sk-text" /><Skeleton className="sk-text sk-short" /></div>
        </div>
      </section>
      <div className="title-body" aria-hidden="true">
        <Skeleton className="sk-text sk-section" />
        {Array.from({ length: 4 }, (_, i) => <div key={i} className="sk-episode"><Skeleton className="sk-episode-thumb" /><div><Skeleton className="sk-text" /><Skeleton className="sk-text sk-short" /></div></div>)}
      </div>
    </div>
  );
}

/** TMDB logos are shared by every season, so the season sits under the logo as its own tag. */
function SeasonTag({ info, lang }: { info?: SeasonInfo; lang?: string }) {
  const [main, ...rest] = info?.label.split(" · ") ?? [];
  return <p className="title-season">
    {main && <b>{main}</b>}{rest.map(part => <span key={part}>{part}</span>)}
    {/* Mobile hides the source kicker, so the language rides along here. */}
    {lang && <i className="lang-tag title-lang" title={`${langLabel(lang)} 소스`}>{lang.toUpperCase()}</i>}
  </p>;
}

export function TitlePage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const media = useMedia(id);
  const location = useLocation();
  const savedEdition = new URLSearchParams(location.search).get("savedEdition");
  // The card that opened this page draws it until the full read arrives; its words, art and the few
  // episodes it carried are shown, and everything that needs the whole title waits.
  const linkCard = (location.state as TitleLinkState | null)?.card;
  const preview = media.data ? undefined : previewDetail(linkCard, id);
  const savedGroup = useGroupWatchlist(id, savedEdition);
  const confirmed = savedGroup.data?.grouped ? savedGroup.data.inWatchlist : Boolean(media.data?.inWatchlist);
  const watchlist = useWatchlistChange(id, confirmed, savedGroup.data?.grouped ? savedEdition! : undefined, savedEdition);
  const watchlistNoteId = useId();
  const [trailer, setTrailer] = useState(false);
  const closeTrailer = useCallback(() => setTrailer(false), []);
  const admin = useMe().data?.role === "admin";
  const sourceMedia = Boolean(media.data && media.data.provider.kind !== "local");
  const downloads = useDownloadStatus(admin && sourceMedia && Boolean(media.data?.id), media.data?.id, true);
  const oneTap = useOneTapDownload();

  const backButton = <button className="title-back" aria-label="이전 화면" onClick={() => window.history.state?.idx > 0 ? navigate(-1) : navigate("/")}><ArrowLeft size={16} /><span>뒤로</span></button>;
  const loading = media.isPending || (!media.data && media.isFetching);
  if (loading && !preview) return <TitleSkeleton back={backButton} />;
  if (media.error instanceof ApiError && media.error.code === "kids-restricted") {
    return <div className="title-page page-pad">{backButton}<EmptyState icon={<ShieldCheck size={40} />} title="어린이 프로필에서는 볼 수 없는 작품이에요" body="12세 이하 등급이거나 가족·키즈 장르인 작품만 볼 수 있어요. 다른 프로필로 바꿔서 보세요." action={<ButtonLink to="/profiles">프로필 바꾸기</ButtonLink>} /></div>;
  }
  if (!media.data && !loading) {
    return <div className="title-page page-pad">{backButton}<EmptyState title="작품 정보를 불러오지 못했습니다" body="소스 연결을 다시 시도하거나 다른 재생 소스를 선택해 주세요." action={<Button onClick={() => void media.refetch()}>다시 시도</Button>} /><TitleSources key={id} id={id} title=""/></div>;
  }

  const m = media.data ?? preview!;
  const partial = !media.data;
  // Until the saved group is known the button stays "내 목록" without a pressed state, and it never
  // writes: another edition would be the wrong target. Transient read errors retry on their own;
  // after a lasting failure, pressing the same button checks again.
  const groupUnknown = Boolean(savedEdition && !savedGroup.data);
  const groupChecking = groupUnknown && savedGroup.isFetching;
  const groupFailed = groupUnknown && savedGroup.isError && !savedGroup.isFetching;
  const inWatchlist = !groupUnknown && watchlist.saved;
  const watchlistNote = groupFailed ? "내 목록 상태를 확인하지 못했어요." : watchlist.failure && watchlistFailureText(watchlist.failure);
  const isMovie = m.type === "movie";
  const trailers = trailerKeys(m);
  const lang = foreignLang(m), season = seasonInfo(m);
  const episodes = m.seasons.flatMap(season => season.episodes);
  const target = m.playTarget;
  const targetEpisode = episodes.find(episode => episode.id === target?.episodeId);
  const resuming = Boolean(target && target.position > 30);
  const ratio = resuming && targetEpisode?.duration ? target!.position / targetEpisode.duration : 0;
  const jobs = jobsByEpisode(downloads.data?.jobs ?? []);
  const saves: ServerSaves | undefined = admin && m.badge !== "LIVE" && sourceMedia && downloads.data?.configured
    ? { quality: downloads.data.quality, entry: episodeId => oneTap.entry(episodeId, jobs.get(episodeId)), start: episodeId => void oneTap.start(episodeId) }
    : undefined;
  const meta = [
    m.year,
    TYPE_LABEL[m.type],
    isMovie ? humanDuration(m.runtime ?? episodes[0]?.duration) : partial ? (m.episodeCount ? `${m.episodeCount}화` : null) : `${episodes.length}화`,
    ...(m.genres ?? []).slice(0, 3)
  ].filter(Boolean);

  return (
    <div className="title-page" aria-busy={partial || undefined}>
      <section className="title-hero">
        <div className="title-backdrop">
          <Artwork src={m.backdrop} fallbackSrc={m.poster} title={m.title} ratio="wide" width={1600} eager labelFallback={false} />
        </div>
        {backButton}
        <div className="title-hero-copy">
          <p className="hero-kicker">{partial && linkCard?.id !== id ? null : m.provider.kind === "local" ? "내 라이브러리" : m.provider.name}{lang && <span className="lang-tag" title={`${langLabel(lang)} 소스`}>{lang.toUpperCase()}</span>}</p>
          <TitleLogo className="title-name" logo={m.logo} title={m.title} />
          {(season || lang) && <SeasonTag info={season} lang={lang} />}
          {m.originalTitle && m.originalTitle !== m.title && <p className="title-original" lang="en">{m.originalTitle}</p>}
          <MetaLine card={m} meta={meta} />
          {resuming && targetEpisode && (
            <div className="hero-progress">
              <ProgressBar ratio={ratio} />
              <span>{isMovie ? `${humanDuration((targetEpisode.duration ?? 0) - target!.position)} 남음` : `${targetEpisode.title} · ${humanDuration((targetEpisode.duration ?? 0) - target!.position)} 남음`}</span>
            </div>
          )}
          <div className="hero-actions">
            {target ? (
              <Button variant="primary" size="l" icon={<Play size={22} fill="currentColor" />} onClick={() => navigate(watchPath(target.episodeId))}>
                {target.label}
              </Button>
            ) : partial ? <Button variant="primary" size="l" icon={<Spinner size={18} />} disabled aria-busy="true">불러오는 중</Button>
              : <Button variant="primary" size="l" disabled>재생할 수 없음</Button>}
            {resuming && (
              <Button variant="secondary" size="l" icon={<RotateCcw size={20} />} onClick={() => navigate(watchPath(target!.episodeId, 0))}>처음부터</Button>
            )}
            <Button
              variant="secondary" size="l"
              icon={inWatchlist ? <Check size={22} /> : <Plus size={22} />}
              aria-pressed={groupUnknown ? undefined : Boolean(inWatchlist)}
              aria-describedby={watchlistNote ? watchlistNoteId : undefined}
              aria-disabled={partial || watchlist.pending || groupChecking || undefined}
              onClick={() => {
                if (partial || watchlist.pending || groupChecking) return;
                if (groupUnknown) void savedGroup.refetch();
                else watchlist.change(!inWatchlist);
              }}
            >{inWatchlist ? "내 목록에 있음" : "내 목록"}</Button>
            {isMovie && saves && episodes[0] && <MovieDownloadButton entry={saves.entry(episodes[0].id)} onStart={() => saves.start(episodes[0].id)} />}
            {trailers.length > 0 && <Button variant="secondary" size="l" icon={<Clapperboard size={20} />} onClick={() => setTrailer(true)}>예고편</Button>}
          </div>
          {watchlistNote && <p id={watchlistNoteId} role="alert" className="title-action-note"><CircleAlert size={15} aria-hidden="true" />{watchlistNote}</p>}
          {isMovie && saves && episodes[0] && <DownloadStatusLine entry={saves.entry(episodes[0].id)} className="hero-download-status" />}
          {m.tagline && <p className="title-tagline">{m.tagline}</p>}
          {m.overview && <TitleOverview key={m.id} text={m.overview} />}
          {m.cast?.length ? <p className="title-cast"><span>출연</span>{m.cast.slice(0, 4).join(", ")}{m.cast.length > 4 ? " 외" : ""}</p> : null}
        </div>
      </section>

      <div className="title-body">
        <InlinePlugins key={`plugins:${m.id}`} placement="detail" />
        <TitleReviews mediaId={m.id} />
        <TitleSources key={m.id} id={m.id} title={m.title}/>
        {!isMovie && <Episodes key={`${currentProfileId()}:${m.id}`} media={m} saves={saves} partial={partial} />}
        {!partial && <PeopleRow key={`people:${m.id}`} people={m.people ?? []} mediaId={m.id} linked={Boolean(m.metadata?.id)} />}
        {!!m.similar?.length && <SimilarRow items={m.similar} />}
        {m.fileInfo && (
          <section className="file-info" aria-label="파일 정보">
            <h2>파일 정보</h2>
            <dl>
              <div><dt>해상도</dt><dd>{m.fileInfo.resolution}</dd></div>
              <div><dt>영상</dt><dd>{m.fileInfo.video}</dd></div>
              <div><dt>오디오</dt><dd>{m.fileInfo.audio}</dd></div>
              <div><dt>컨테이너</dt><dd>{m.fileInfo.container}</dd></div>
              <div><dt>용량</dt><dd>{fileSize(m.fileInfo.size)}</dd></div>
            </dl>
          </section>
        )}
        {!partial && <MetadataCredit media={m} />}
      </div>
      {trailer && trailers.length > 0 && <TrailerDialog key={`${m.id}:${trailers.join(",")}`} mediaId={m.id} keys={trailers} title={m.title} onClose={closeTrailer} />}
    </div>
  );
}

/** /play/:mediaId — resolve the play target, then hand over to the player. */
export function PlayRedirect() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  // A card that already knows its play target goes straight to the player; the detail read is only
  // needed when it doesn't.
  const known = cardEpisodes((useLocation().state as TitleLinkState | null)?.card, id)?.playTarget;
  const media = useMedia(known ? "" : id);
  useEffect(() => {
    if (known) navigate(watchPath(known.episodeId), { replace: true });
    else if (media.data?.playTarget) navigate(watchPath(media.data.playTarget.episodeId), { replace: true });
    else if (media.data || (media.isError && !media.isFetching)) navigate(`/title/${encodeURIComponent(id)}`, { replace: true });
  }, [known, media.data, media.isError, id, navigate]);
  return <div className="player-boot" />;
}
