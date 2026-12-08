// MOA API contract shared by apps/web and apps/server.
// Every JSON endpoint is under /api. Profile-scoped endpoints read the
// `X-Moa-Profile` header; requests without a valid profile get 401
// { error: "profile-required" }.

export const PROFILE_HEADER = "X-Moa-Profile";

export type MediaType = "movie" | "series" | "anime";
export type ProviderKind = "local" | "mangayomi-js" | "aniyomi-apk";

export interface ApiError { error: string; message?: string }
export interface Page<T> { refreshing?: boolean; items: T[]; page: number; hasNextPage: boolean; total?: number }

/* ---------- Profiles ---------- */

export interface Profile {
  hasPin?: boolean;
  avatar?: string | null;
  id: string;
  name: string;
  /** One of PROFILE_COLORS; the UI renders the avatar from it. */
  color: string;
  kids: boolean;
  createdAt: string;
}
export const PROFILE_COLORS = ["red", "blue", "green", "amber", "violet", "teal"] as const;
// GET    /api/profiles                 -> Profile[]          (no profile header needed)
// POST   /api/profiles                 { name, color?, kids? } -> Profile
// PATCH  /api/profiles/:id             { name?, color?, kids? } -> Profile
// DELETE /api/profiles/:id             -> 204

/* ---------- Images ---------- */
// Image fields are server-relative URLs (e.g. "/api/images/<key>?w=342") or
// absolute https URLs for remote sources. `?w=` requests a resized WebP.
// Any image may be missing; the UI has designed fallbacks.

export interface ProviderRef { id: string; name: string; kind: ProviderKind; lang?: string; iconUrl?: string }

/* ---------- Cards and detail ---------- */

export interface ProgressSummary {
  episodeId: string;
  /** 0..1 progress of that episode. */
  ratio: number;
  /** e.g. "S2:E3 · 12분 남음" or "38분 남음" — ready to display. */
  label: string;
}

export interface SeasonInfo { kind: "season" | "part" | "final" | "movie" | "ova" | "special"; season?: number; part?: number; label: string }

export interface ResumeTarget {
  /** Private JPEG for this exact progress revision and integer resume second on Home. Requires the profile header. */
  sceneUrl?: string;
  /** Server revision of the unfinished episode's progress. */
  updatedAt?: string;
  /** Thumbnail of the partially watched target episode, including cached metadata stills. */
  thumb?: string;
  episodeId: string;
  position: number;
  label: string;
  kind: 'resume' | 'next';
}
export interface MediaCard {
  /** Stable identity of the visible title group, independent of its representative source. */
  groupId?: string;
  /** Visible selected members used to reconcile incremental search cards. */
  groupMemberIds?: string[];
  /** Allowed member whose playback history supplies resume/progress for this group. */
  resumeMediaId?: string;
  /** Saved representative whose group is managed when opening this watchlist card. */
  watchlistMediaId?: string;
  seasonInfo?: SeasonInfo;
  audio?: 'sub' | 'dub';
  baseTitle?: string;
  /** Query relevance, 0..1; present when resolve receives query. */
  relevance?: number;
  originalTitle?: string;
  sourceCount?: number;
  /** Distinct languages of the selected grouped sources; local has no language. */
  langs?: string[];
  id: string;
  title: string;
  type: MediaType;
  /** 2:3 poster. */
  poster?: string;
  /** 16:9 landscape image (backdrop or a frame grab). */
  backdrop?: string;
  year?: number;
  genres?: string[];
  provider: ProviderRef;
  /** Number of episodes for series/anime. */
  episodeCount?: number;
  /** Stored episodes near the play target for the linked detail edition. */
  episodePreview?: { season: number; episodes: Episode[]; playTarget: MediaDetail["playTarget"] };
  /** Available episodes after the latest watched episode, never premiere schedules. */
  unseenEpisodeCount?: number;
  /** Last observed source episode-list change, independent of metadata refresh. */
  episodesUpdatedAt?: string;
  progress?: ProgressSummary;
  /** Next playable target; does not create viewing progress. */
  resume?: ResumeTarget;
  inWatchlist?: boolean;
  /** Short label for a corner badge, e.g. "새 에피소드", "4K". */
  badge?: string;
  addedAt?: string;
  /** Title logo (transparent PNG) from metadata, shown instead of text in banners. */
  logo?: string;
  /** 0..10 audience score from metadata. */
  rating?: number;
  /** Age rating, e.g. "15", "ALL". */
  certification?: string;
  overview?: string;
}

export interface EpisodeProgress { position: number; duration: number; completed: boolean; updatedAt: string }

export interface Episode {
  id: string;
  mediaId: string;
  season: number;
  number: number;
  title: string;
  overview?: string;
  /** 16:9 thumbnail. */
  thumb?: string;
  /** Seconds. */
  duration?: number;
  airDate?: string;
  /** Episode name from metadata, when the source only has "N화". */
  name?: string;
  progress?: EpisodeProgress;
}

export interface Season { number: number; title: string; episodes: Episode[] }

export interface FranchiseSeason {
  key: string;
  label: string;
  season?: number;
  part?: number;
  final?: boolean;
  mediaId: string;
  seasonNumber?: number;
  episodeCount?: number;
  year?: number;
  provider: ProviderRef;
  current: boolean;
}
export interface Franchise { title: string; seasons: FranchiseSeason[]; complete: boolean }
// GET /api/media/:id/franchise -> Franchise

export interface MediaDetail extends MediaCard {
  refreshing?: boolean;
  overview?: string;
  rating?: number;
  /** Seconds, movies only. */
  runtime?: number;
  cast?: string[];
  seasons: Season[];
  /** What the main "play" button should start. Null only if nothing is playable. */
  playTarget: { episodeId: string; position: number; label: string } | null;
  /** Same title found through other providers (phase 2). */
  alternatives?: MediaCard[];
  /** Local files: technical info shown in the detail footer. */
  fileInfo?: { container: string; video: string; audio: string; resolution: string; size: number };
  tagline?: string;
  people?: Person[];
  /** YouTube video key. */
  trailer?: string;
  /** Ordered YouTube candidates; playback availability is determined on the viewing device. */
  trailers?: string[];
  similar?: MetadataCandidate[];
  /** Current metadata link. Absent when metadata is not configured. */
  metadata?: MetadataLink;
}

export type MetadataKind = "tv" | "movie";
export interface Person { name: string; role?: string; photo?: string; identity?: { provider: string; id: string } }
export interface MetadataCandidate { genreIds?: number[]; kind: MetadataKind; id: number; title: string; originalTitle?: string; year?: number; poster?: string; overview?: string; seasons?: number }
export interface MetadataLink { status: "auto" | "manual" | "none" | "off" | "pending"; kind?: MetadataKind; id?: number; season?: number; title?: string }
// GET   /api/metadata/status -> { tmdb: boolean }
// GET   /api/media/:id/metadata/search?q= -> MetadataCandidate[]
// PATCH /api/media/:id/metadata { action: "link", kind, tmdbId, season? } | { action: "off" | "auto" } -> MetadataLink
// GET /api/media/:id -> MediaDetail

/* ---------- Browse ---------- */

export interface Row {
  id: string;
  title: string;
  kind: "continue" | "watchlist" | "recent" | "media" | "genre";
  /** Landscape rows (continue watching) use 16:9 cards. */
  layout: "poster" | "landscape";
  items: MediaCard[];
  /** Optional link target for "모두 보기". */
  more?: { path: string };
}

export interface HomeResponse {
  refreshing?: boolean;
  /** 1..5 featured items for the rotating hero. */
  hero: MediaCard[];
  rows: Row[];
}
// GET /api/home?type=movie|series|anime&providers=&continueScope=tab|all&watchlistScope=tab|all -> HomeResponse
// Scope defaults to tab; main Home requests all for personal rows. Type/profile/kids filters still apply.
// PUT /api/home/continue/:mediaId/hidden (grouped cards supply groupId and resumeMediaId) -> { mediaIds: string[] } for the current profile
// GET /api/media?type=&genre=&provider=&sort=recent|title|year&page= -> Page<MediaCard>
// GET /api/genres?type= -> string[]

/** genreMatch marks results found only by a persisted genre. */
export interface SearchGroup { provider: ProviderRef; items: (MediaCard & { genreMatch?: true })[]; error?: string }
// GET /api/search?q= -> { query: string; groups: SearchGroup[] }

/* ---------- Watchlist / history / progress ---------- */
// GET    /api/watchlist                -> MediaCard[]
// PUT    /api/watchlist/:mediaId       -> 204
// DELETE /api/watchlist/:mediaId       -> 204
// GET    /api/history?page=&groupHistory= -> Page<HistoryEntry> (omit groupHistory to use the profile setting)
// DELETE /api/history/media/:mediaId -> 204 (current profile, whole title)
// DELETE /api/history/:episodeId       -> 204
// PUT    /api/media/:id/watch-status   WatchStatusUpdate -> 204
// POST   /api/progress                 ProgressUpdate -> EpisodeProgress
//   Marks completed when position >= 90% of duration or < 120s remain.

/** Resume stills fill a phone-width Continue Watching card without visible upscaling blocks. */
export const RESUME_SCENE_WIDTH = 640;
export const RESUME_SCENE_HEIGHT = 360;
export const MAX_RESUME_SCENE_LENGTH = 128 * 1024;
export interface ResumeSceneUpload {
  /** Integer media time of the captured frame. Must equal floor(position). */
  second: number;
  /** JPEG data URL, up to MAX_RESUME_SCENE_LENGTH characters and RESUME_SCENE_WIDTH×RESUME_SCENE_HEIGHT pixels. */
  image: string;
}
export type WatchStatusUpdate =
  | { scope: 'episode'; episodeId: string; watched: boolean }
  | { scope: 'season'; season: number; watched?: true; throughEpisodeId?: string }
  | { scope: 'season'; season: number; watched: false; throughEpisodeId?: never };

export interface ProgressUpdate {
  /** Echo the revision from the start of this viewing, including on a final save. */
  watchRevision?: string;
  episodeId: string;
  position: number;
  duration: number;
  continueVisibility?: PlaybackSession['continueVisibility'];
  scene?: ResumeSceneUpload;
}

export interface HistoryEntry { media: MediaCard; episode: Episode; watchedAt: string; groupedCount?: number }

/* ---------- Playback ---------- */

export interface ClientCapabilities {
  /** Results of MediaSource.isTypeSupported for common codecs. */
  h264: boolean;
  hevc: boolean;
  av1: boolean;
  vp9?: boolean;
  /** Audio codecs the client can decode, e.g. ["aac","mp3","opus","flac","ac3","eac3"]. */
  audioCodecs?: string[];
  /** Max height the client wants, e.g. 1080. */
  maxHeight?: number;
}

export const PLUGIN_API_VERSION = 2;
export interface WebsitePlugin {
  apiVersion: number;
  minMoaVersion?: string;
  hooks?: Array<'catalog.transform' | 'title.people' | 'title.reviews'>;
  compatibility?: { supported: boolean; apiVersion: number; moaVersion: string | null };
  revision: string;
  id: string;
  name: string;
  version: string;
  description: string;
  placements: Array<'app' | 'settings' | 'player' | 'home' | 'detail'>;
  permissions: Array<'app.context' | 'app.navigate' | 'ui' | 'player.context' | 'player.control' | 'subtitles.import' | 'storage' | 'notifications' | 'catalog.modify' | 'discovery.read' | 'metadata.read' | 'history.read' | 'watchlist.read' | 'schedule.read' | 'boxoffice.read' | 'reviews.read'>;
  kind: 'html' | 'script';
  actions?: Array<{ id: string; label: string }>;
  connect: string[];
  enabled: boolean;
  updateUrl?: string;
  storage?: { bytes: number; profiles: number };
}
export interface WebsitePluginPackage extends Omit<WebsitePlugin, 'enabled' | 'revision' | 'kind' | 'compatibility' | 'storage'> { html?: string; script?: string }
export interface WebsitePluginData { profileId: string; profileName: string; bytes: number; value: Record<string, unknown> }
export type WebsitePluginRuntime = Pick<WebsitePlugin, 'id' | 'name' | 'revision' | 'kind' | 'placements' | 'permissions' | 'actions' | 'hooks' | 'enabled'>;

export interface SubtitleTrack {
  id: string;
  label: string;
  lang?: string;
  /** "ass" is rendered with libass in the browser; "vtt" via <track>. */
  format: "vtt" | "ass";
  url: string;
  default?: boolean;
  /** Embedded tracks are extracted by the server on demand. */
  embedded?: boolean;
  source?: "embedded" | "local" | "extension" | "upload" | "online" | "translation";
  /** Online subtitles: who made it and where it came from (display as text). */
  provenance?: { creatorName: string; sourceUrl: string };
}

export type SubtitlePreference = Pick<SubtitleTrack, 'id' | 'source' | 'label' | 'lang' | 'format'> & { episodeId: string };
export interface SubtitleMemory { retentionDays: number; count: number }
export interface SubtitleSelection { choice?: SubtitlePreference | null; recommendation?: SubtitlePreference }

export interface SavedSubtitle {
  id: string;
  source: 'upload' | 'translation' | 'online';
  name: string;
  title: string;
  episodes: (Pick<Episode, 'id' | 'mediaId' | 'season' | 'number' | 'title'> & { mediaTitle: string })[];
  profile: string | null;
  format: 'ass' | 'vtt';
  bytes: number;
  createdAt: number;
  complete: boolean;
}

/* ---------- Online Korean subtitles ---------- */

export interface OnlineSubtitleCandidate {
  id: string;
  creatorName: string;
  sourceUrl: string;
  filename: string;
  format: "ass" | "vtt";
  /** Episode the file claims to be for (may differ from the request). */
  matchedEpisode: number;
  /** 0..1 */
  confidence: number;
}

export interface OnlineSubtitleQuery {
  title: string;
  season: number;
  episode: number;
  /** Absolute episode = season-relative episode + episodeOffset. */
  episodeOffset: number;
  aliases?: string[];
  mapping?: 'source' | 'absolute-to-season' | 'part-to-season' | 'manual';
  warnings?: string[];
}

export interface OnlineSubtitleIssue {
  kind: 'access-denied' | 'timeout' | 'fetch-failed' | 'not-found';
  creatorName?: string;
}
export interface OnlineSubtitleSearch {
  /** Summarized failures; never includes network URLs or raw exception text. */
  issues?: OnlineSubtitleIssue[];
  query?: OnlineSubtitleQuery;
  /** False when numbering requires user review. Manual application is still allowed. */
  autoApply?: boolean;
  searchId: string;
  /** Korean title the search actually used, e.g. "최애의 아이 2기". */
  resolvedTitle: string;
  candidates: OnlineSubtitleCandidate[];
  /** Some sources timed out; more may exist. */
  partial: boolean;
  expiresAt: number;
}
// GET    /api/episodes/:id/subtitles/online          -> OnlineSubtitleSearch   (may take up to ~12s)
// POST   /api/episodes/:id/subtitles/online          { searchId, candidateId } -> SubtitleTrack (saved; included in later sessions)
// DELETE /api/episodes/:id/subtitles/:subtitleId     -> 204 (admin, online subtitle)
// DELETE /api/episodes/:id/subtitles/uploads/:trackId -> 204 (profile-owned upload, SubtitleTrack.id)

export interface AudioTrack { id: string; label: string; lang?: string; default?: boolean }

/** Highest known height within a target, otherwise the lowest available. Source order breaks ties. */
export function preferredResolutionIndex(heights: readonly (number | undefined)[], target?: number): number | undefined {
  if (!Number.isFinite(target) || target! <= 0) return;
  const known = heights.map((height, index) => ({ height, index }))
    .filter((item): item is { height: number; index: number } => Number.isFinite(item.height) && item.height! > 0)
    .sort((a, b) => b.height - a.height || a.index - b.index);
  return known.find(item => item.height <= target!)?.index
    ?? known.find(item => item.height === known.at(-1)?.height)?.index;
}

export interface PlaybackSession {
  /** Present after a manual watch-status edit or history deletion for this episode and profile. */
  watchRevision?: string;
  /** When true, the progress endpoint accepts an optional ResumeSceneUpload from this session. */
  supportsResumeScenes?: boolean;
  /** Echo on progress saves after a hide or manual history change. Older players already echo this entire object. */
  continueVisibility?: { token: string; startPosition: number; watchRevision?: string };
  saved?: boolean;
  /** A row-major JPEG sheet for local file playback. GET url?index=N, zero-based. */
  previewSheet?: { url: string; interval: number; columns: number; rows: number; width: number; height: number };
  /** APK process must stay alive; client sends heartbeats while paused and can recreate an expired session once. */
  runtimeDependent?: boolean;
  /** The first upstream media request may need a fresh extraction for this selection. */
  reusedCandidate?: boolean;
  sessionId: string;
  episodeId: string;
  /** Shown in the player's title bar. */
  mediaId: string;
  mediaTitle: string;
  mediaType: MediaType;
  /** Episode title for series/anime ("3화", "The Stage"); omitted for movies. */
  episodeTitle?: string;
  /** Compact position label, e.g. "S2:E3"; omitted for movies. */
  episodeLabel?: string;
  /** direct = original file over Range; remux/transcode = HLS. */
  mode: "direct" | "remux" | "transcode";
  url: string;
  mime: "video/mp4" | "video/webm" | "application/vnd.apple.mpegurl";
  duration: number;
  live?: boolean;
  streams?: Array<{ id: string; label: string; /** Explicit source resolution; server names such as HD-1 are not resolutions. */ height?: number }>;
  streamId?: string;
  startPosition: number;
  subtitles: SubtitleTrack[];
  audioTracks: AudioTrack[];
  /** Episode to offer in the "다음 화" card; null for the last one / movies. */
  next: { episodeId: string; title: string; label: string; thumb?: string } | null;
  /** Optional skip markers (seconds). */
  markers?: {
    introStart?: number;
    introEnd?: number;
    creditsStart?: number;
    /** End of the ending song; content after it (post-credits scene) is still part of the episode. */
    creditsEnd?: number;
    source?: "manual" | "fingerprint" | "aniskip" | "theintrodb";
    provenance?: {intro?: "manual" | "fingerprint" | "aniskip" | "theintrodb"; credits?: "manual" | "fingerprint" | "aniskip" | "theintrodb"};
  };
  /** Font URLs for ASS rendering (attachments in MKV). */
  fonts?: string[];
}
// POST   /api/playback   { episodeId, capabilities, audioTrackId?, startPosition? } -> PlaybackSession
// DELETE /api/playback/:sessionId -> 204
// Session URLs live under /api/playback/:sessionId/... and expire after
// 30 minutes without requests. They work without the profile header (the URL
// is the capability within the authenticated account) so <video>, <track> and libass can fetch them; if the
// header is present it must match the session's profile. Image URLs likewise.

/* ---------- Local library ---------- */

export interface LibraryFolder { id: string; path: string; type: MediaType; label: string; itemCount: number; lastScanAt?: string }
export interface ScanStatus { running: boolean; phase?: "listing" | "probing" | "thumbnails"; done: number; total: number; startedAt?: string; error?: string }
// GET    /api/library/folders          -> LibraryFolder[]
// POST   /api/library/folders          { path, type, label? } -> LibraryFolder   (path must be under MOA_MEDIA_ROOT)
// DELETE /api/library/folders/:id      -> 204
// GET    /api/library/browse?path=     -> { path: string; dirs: string[] }  (folder picker, within MOA_MEDIA_ROOT)
// POST   /api/library/scan             -> ScanStatus
// GET    /api/library/status           -> ScanStatus

/* ---------- Settings ---------- */

export const PLAYER_SHORTCUT_LABELS = {
  playPause: '재생·일시정지', seekBackward: '설정한 간격 뒤로', seekForward: '설정한 간격 앞으로',
  volumeUp: '음량 높이기', volumeDown: '음량 낮추기', fullscreen: '전체 화면', mute: '음소거',
  nextEpisode: '다음 화', subtitles: '자막 켜기·끄기', speedDown: '재생 속도 낮추기', speedUp: '재생 속도 높이기',
  subtitleEarlier: '자막 0.5초 앞당기기', subtitleLater: '자막 0.5초 늦추기'
} as const;
export type PlayerShortcutAction = keyof typeof PLAYER_SHORTCUT_LABELS;
export type PlayerShortcuts = Record<PlayerShortcutAction, string | null>;
export const DEFAULT_PLAYER_SHORTCUTS: PlayerShortcuts = {
  playPause: 'KeyK', seekBackward: 'KeyJ', seekForward: 'KeyL', volumeUp: 'ArrowUp', volumeDown: 'ArrowDown',
  fullscreen: 'KeyF', mute: 'KeyM', nextEpisode: 'KeyN', subtitles: 'KeyC', speedDown: 'Shift+Comma',
  speedUp: 'Shift+Period', subtitleEarlier: 'BracketLeft', subtitleLater: 'BracketRight'
};
const keyNames: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', Comma: ',', Period: '.', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Slash: '/', Backslash: '\\', Backquote: '`', Minus: '-', Equal: '=' };
export const playerShortcutLabel = (value: string | null): string => value === null ? '' : value.split('+').map(key => key.startsWith('Key') ? key.slice(3) : keyNames[key] ?? key).join(' + ');
const allowedCode = /^(?:Key[A-Z]|ArrowUp|ArrowDown|Comma|Period|BracketLeft|BracketRight|Semicolon|Quote|Slash|Backslash|Backquote|Minus|Equal)$/;

export function keyboardShortcutKey(event: { code: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing?: boolean }): string | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing || !allowedCode.test(event.code)) return null;
  return `${event.shiftKey ? 'Shift+' : ''}${event.code}`;
}

export function isPlayerShortcuts(value: unknown): value is PlayerShortcuts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length !== Object.keys(DEFAULT_PLAYER_SHORTCUTS).length) return false;
  const used = new Set<string>();
  return entries.every(([action, key]) => {
    if (!Object.hasOwn(DEFAULT_PLAYER_SHORTCUTS, action)) return false;
    if (key === null) return true;
    if (typeof key !== 'string' || !allowedCode.test(key.replace(/^Shift\+/, '')) || used.has(key)) return false;
    used.add(key);
    return true;
  });
}

export interface NavigationTab {
  sourceFilters?: Record<string, BrowseSelection>;
  id: string;
  name: string;
  sourceIds: string[];
  includeLocal: boolean;
}

export type ShortsCategory = 'movie' | 'series' | 'anime';
export interface Settings {
  /** Experimental trailer discovery; per-profile and off unless explicitly enabled. */
  shortsEnabled?: boolean;
  shortsScreenFit?: boolean;
  shortsPlayback?: 'embed' | 'native';
  shortsQuality?: 'auto' | '360p' | '480p' | '720p';
  shortsCategories?: ShortsCategory[];
  shortsMode?: 'mixed' | 'personal' | 'popular';
  shortsHideWatched?: boolean;
  shortsRepeatDays?: 0 | 1 | 7 | 30;
  recommendationsEnabled?: boolean;
  anilistRecommendationsEnabled?: boolean;
  generalSkipEnabled?: boolean;
  /** Per-profile navigation. Omitted uses source-based defaults. */
  navigation?: NavigationTab[];
  /** Show one history entry per title. Does not merge stored episode records. */
  groupHistory: boolean;
  /** Capture and display stills on Home continue-watching cards for this profile. Defaults to true. */
  showResumeScene: boolean;
  autoplayNext: boolean;
  /** Seconds before the next episode starts automatically. */
  autoplayDelay: number;
  /** Start the next-episode countdown this many seconds before an unmarked video ends. Zero waits for EOF. */
  nextEpisodeLeadSeconds?: number;
  defaultSubtitleLang: string;
  subtitleSize: "small" | "medium" | "large" | "xlarge";
  subtitleScale?: number | null;
  subtitleBackground?: "original" | "none" | "soft" | "solid";
  subtitleShadow?: number | null;
  subtitleOutline?: number | null;
  subtitleHeight?: number;
  subtitlePadding?: number;
  /** Explicit opt-in; older records without the flag keep their custom ASS appearance. */
  subtitlePreserveAss?: boolean;
  subtitleStep?: 1 | 5 | 10;
  preferredQuality: "auto" | "1080" | "720" | "480";
  hardwareTranscoding: boolean;
  /** Search Korean subtitles online when an anime episode has none. */
  autoFetchSubtitles: boolean;
  /** Compare dialogue timing before applying a confident constant offset. */
  experimentalSubtitleSync: boolean;
  experimentalSegmentedSubtitleSync: boolean;
  translationMode: "manual" | "ask" | "auto";
  /** Preferred original when automatic translation is needed. */
  translationSourcePriority: "site" | "jimaku";
  /** Do not auto-search/translate unknown-language site tracks; explicit foreign languages are exempt. */
  skipSubtitleSearchWithSiteTrack: boolean;
  /** Skip translation offers, automatic Jimaku lookup and auto translation when the video has no subtitle track. */
  skipTranslationWithoutSubtitles: boolean;
}
// GET   /api/settings -> Settings
// PATCH /api/settings Partial<Settings> -> Settings

// GET /api/health -> { ok: true, version: string }

/* ---------- Video sources ---------- */
export interface VideoSource {
  /** Server-cached source icon; used on the source management screen. */
  iconUrl?: string;
  kind?: "mangayomi-js" | "aniyomi-apk";
  rollbackVersion?: string;
  health?: { ok: boolean; checkedAt: string; action: string; code?: string };
  id: string; name: string; version: string; installedVersion?: string;
  installed: boolean; enabled: boolean; type: MediaType; live: boolean;
  repository: string; lang: string; notes?: string;
}
export interface SourcePreference {
  key: string; title: string; summary?: string; kind: "text" | "boolean" | "select" | "multi-select";
  disabled?: boolean;
  secret: boolean; configured?: boolean; value?: string | boolean | number | string[];
  choices?: readonly { label: string; value: string | number }[];
}
export interface SourcePreload {
  sourceId: string; state: 'idle' | 'running' | 'completed' | 'cancelled' | 'limited' | 'failed';
  pages: number; items: number; cachedItems: number; startedAt?: string; updatedAt?: string; error?: string;
}
// GET /api/sources -> VideoSource[]
// POST /api/sources/refresh { url? } -> VideoSource[]
// POST /api/sources/:id/install -> VideoSource
// PATCH /api/sources/:id { enabled?, type?, live? } -> VideoSource
// GET/PATCH /api/sources/:id/preferences -> SourcePreference[]
// GET /api/sources/:id/browse?mode=popular|latest|search&q=&page= -> Page<MediaCard>

export interface NetworkSettings { defaultProxy: string; revision: number; byedpi?: { available: boolean; enabled: boolean; running: boolean; proxy: string } }
// GET /api/network -> NetworkSettings; defaultProxy retains the manual address while ByeDPI is enabled.
// PATCH /api/network {defaultProxy,revision,byedpiEnabled?}; per-source overrides still win.
// POST /api/network/test { defaultProxy, byedpiEnabled? } -> { ok: true, elapsedMs: number, sources: number }

export type FilterValue = string | number | boolean | { index: number; ascending: boolean };
export interface SourceFilter { id: string; position: number; groupPosition?: number; label: string; kind: 'header'|'separator'|'select'|'sort'|'checkbox'|'text'|'tri_state'; options?: string[]; defaultValue?: FilterValue }
export interface FilterChange { position: number; groupPosition?: number; value: FilterValue }
export interface BrowseSchema { revision: string; availableModes: string[]; filters: SourceFilter[] }
export interface BrowseSelection { revision: string; filters: FilterChange[] }
// POST /api/media/groups/resolve { ids: string[], query?: string } -> MediaCard[]
export interface TitleGroup { id: string; manual: boolean; members: MediaCard[] }

/* ---------- Accounts (auth service: /__moa/api) ---------- */
export type DeviceSettings = Pick<Settings, 'subtitleSize' | 'subtitleScale' | 'subtitleBackground' | 'subtitleShadow' | 'subtitleOutline' | 'subtitleHeight' | 'subtitlePadding' | 'subtitlePreserveAss' | 'subtitleStep'> & {
  /** null follows the device's mobile/desktop default. */
  shortsScreenFit: boolean | null;
  playerShortcuts: PlayerShortcuts;
  experimentalAnime4k: boolean;
  fullscreenOnPlay: boolean; autoSkip: boolean; seekStep: 5 | 10 | 15 | 30; holdSpeed: 1.25 | 1.5 | 2 | 2.5 | 3; videoFill: boolean; seasonSwitcher: boolean; titleGrouping: boolean;
};
export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = { experimentalAnime4k: false, playerShortcuts: DEFAULT_PLAYER_SHORTCUTS, shortsScreenFit: null, fullscreenOnPlay: true, autoSkip: false, seekStep: 10, holdSpeed: 2, videoFill: false, seasonSwitcher: true, titleGrouping: true, subtitleSize: 'medium', subtitleScale: null, subtitleBackground: 'original', subtitleShadow: null, subtitleOutline: null, subtitleHeight: 0, subtitlePadding: 6, subtitlePreserveAss: false, subtitleStep: 5 };

export const ACCOUNT_PERMISSIONS = ['video.watch', 'subtitles.add', 'subtitles.translate'] as const;
export type AccountPermission = typeof ACCOUNT_PERMISSIONS[number];
export interface Account { id: string; username: string; role: 'admin' | 'member'; permissions: AccountPermission[] }
export interface Invite {
  id: string; code: string; url: string; label: string; maxUses: number | null; uses: number;
  expiresAt: string | null; revoked: boolean; createdAt: string;
  status: 'active' | 'expired' | 'used-up' | 'revoked';
}
export interface AccountSummary extends Account {
  disabled: boolean; createdAt: string; lastLoginAt: string | null; inviteLabel: string | null;
}

/** Admin source removal preview. profilesAffected counts distinct profiles with deleted data or tab references. */
export interface SourceRemovalImpact {
  mediaCount: number;
  episodeCount: number;
  progressCount: number;
  watchlistCount: number;
  profilesAffected: number;
}
export interface SourceRemovalResult { removedIds: string[]; impact: SourceRemovalImpact }
export interface DefaultNavigation { navigation: NavigationTab[] | null }
export type DefaultNavigationUpdate = DefaultNavigation | { fromProfile: true };

export interface UpdatePolicy {
  channel: 'stable' | 'beta';
}
export interface UpdateHistory {
  version: string; previous: string; at: number; outcome: 'complete' | 'rolled-back' | 'failed';
}
export interface ReleaseDiscovery {
  repository: string; currentVersion: string | null; latestVersion: string | null; updateAvailable: boolean | null; checkedAt: number; error: string | null;
  releases: Array<{ version: string; url: string; publishedAt: string }>;
}
export interface SystemInfo {
  os: string; kernel: string; architecture: string; nodeVersion: string; version: string; revision: string;
  deployment: string; cpuCount: number; memoryTotal: number; memoryUsed: number; uptimeSeconds: number;
}
export type OptionalComponentId = 'apk' | 'browser';
export interface OptionalComponent {
  id: OptionalComponentId; installed: boolean; enabled: boolean; managed: boolean; supported: boolean;
  reason: string | null; downloadBytes: number | null;
}
export interface ComponentsStatus {
  available: boolean; reason: string | null; currentVersion: string | null; items: OptionalComponent[];
  busy: boolean; phase: UpdateStatus['state']; error: string | null;
  operation: { id: OptionalComponentId; enabled: boolean; state: 'working' | 'complete' | 'failed' | 'rolled-back'; error: string | null } | null;
}
// GET /api/admin/components -> ComponentsStatus
// POST /api/admin/components/:id {enabled:boolean} -> 202 ComponentsStatus
// POST /api/admin/updates/check refreshes component availability as well.
export interface UpdateStatus {
  configured: boolean; connected: boolean;
  state: 'idle' | 'checking' | 'updating' | 'current' | 'available' | 'blocked' | 'failed' | 'restart-required'
    | 'downloading' | 'preflight' | 'backup' | 'applying' | 'verifying' | 'rolling-back' | 'rolled-back' | 'recovery-required';
  mode: 'git' | 'docker' | 'release' | null;
  current: string; latest: string | null; branch: string | null;
  behind: number; ahead: number; checkedAt: number | null; error: string | null;
  policy?: UpdatePolicy; nextCheckAt?: number | null; notesUrl?: string | null;
  components?: OptionalComponent[]; componentSupport?: boolean; componentOperation?: ComponentsStatus['operation'];
  updaterVersion?: string; history?: UpdateHistory[]; discovery?: ReleaseDiscovery;
}

/* ---------- Gemini subtitle translation ---------- */
export const TRANSLATION_MAX_KEYS = 20;
export interface TranslationConfig { provider: "gemini" | "openai"; baseUrl: string; configured: boolean; enabled: boolean; model: string; batchSize: number; requestIntervalMs: number; retryCount: number; keys: { id: string; label: string; test?: { ok: boolean; error?: string } }[] }
export interface TranslationJob {
  revision: number;
  partial: boolean;
  translatedRanges: { start: number; end: number }[];
  id: string; episodeId: string; state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  done: number; total: number; model: string; cached: boolean; error?: string; track?: SubtitleTrack;
}
export interface JimakuCandidate {
  id: string; title: string; filename: string; format: 'ass'|'vtt'|'srt'|'smi'; language: 'ja'; sourceUrl: string;
  episode?: number; match: 'episode'|'movie'|'unverified';
}
export interface JimakuSearch {
  searchId: string; query: { title: string; season: number; episode: number }; candidates: JimakuCandidate[]; warning?: string;
}

export type { RemoteAccessMode, RemoteAccessState, RemoteAccessConfig, RemoteAccessConfigure, RemoteAccessStatus } from './remote-access.js';

/* ---------- Recommendations and saved source videos ---------- */
export interface RecommendationItem extends MetadataCandidate {
  key: string;
  reason: string;
  href: string;
}
export interface RecommendationsResponse {
  refreshAfterMs?: number;
  items: RecommendationItem[];
  status: 'ready' | 'disabled' | 'unconfigured' | 'insufficient-history';
}
export type DownloadState = 'queued' | 'resolving' | 'downloading' | 'finalizing' | 'ready' | 'failed' | 'cancelled' | 'interrupted';
export interface DownloadJob {
  id: string; episodeId: string; mediaId: string; title: string; episodeTitle: string;
  state: DownloadState; bytes: number; totalBytes: number | null; error: string | null;
  createdAt: string; updatedAt: string; quality: string | null;
}
export type DownloadQuality = 'best' | '1080p' | '720p' | '480p';
export interface DownloadStatus {
  enabled: boolean; allowed: boolean; storageReady: boolean; quality: DownloadQuality;
  configured: boolean; reason: string | null; quotaBytes: number; usedBytes: number;
  jobs: DownloadJob[];
  /** Active jobs across the entire server, independent of page/title filters. */
  activeJobs?: number; totalJobs?: number; nextCursor?: string | null;
}
export interface DownloadBatchPreview { total:number; eligible:number; skipped:number }
export interface DownloadBatchResult { total:number; added:number; skipped:number }
export interface DownloadChoice { id: string; label: string }
export interface EpisodeDownloadStatus {
  saved: boolean; job?: DownloadJob;
}

export interface HistoryQuery { cursor?: string; limit?: number; since?: string }
export interface HistoryRecord { mediaId:string;episodeId:string;title:string;episodeTitle:string;season:number;episode:number;position:number;duration:number;completed:boolean;updatedAt:string;tmdb?:{kind:'tv'|'movie';id:number} }
export interface HistoryPage { revision:string;items:HistoryRecord[];nextCursor:string|null }
export interface WatchlistQuery { cursor?: string; limit?: number; since?: string }
export interface WatchlistRecord { mediaId: string; title: string; type: MediaType; addedAt: string; tmdb?: { kind: 'tv' | 'movie'; id: number } }
export interface WatchlistPage { revision: string; items: WatchlistRecord[]; nextCursor: string | null }
/** Fixed provider query; no arbitrary URLs or API credentials cross the plugin boundary. */
export interface TrendingQuery { kind: 'movie' | 'tv'; window: 'day' | 'week' }
/** External identity is the tuple (provider, kind, id); id is opaque, never a MOA media ID. */
export interface DiscoveryItem {
  provider: string;
  kind: 'movie' | 'tv';
  id: string;
  title: string;
  originalTitle?: string;
  year?: number;
  poster?: string;
  overview?: string;
}
export interface TrendingResponse {
  provider: string;
  status: 'ready' | 'unconfigured' | 'restricted' | 'unavailable';
  items: DiscoveryItem[];
  updatedAt: string | null;
  stale: boolean;
}

/** Provider identities are opaque and scoped by provider, kind and id. */
export interface LinkedPluginTitle {
  mediaId: string; provider: string; kind: 'movie' | 'tv'; id: string; name: string; scope: 'movie' | 'series';
}
export interface PersonCredit { provider: string; id: string; name: string; photo?: string; roles: string[] }
export interface TitlePeople { cast: PersonCredit[]; crew: PersonCredit[]; truncated: boolean }
export type PeopleStatus = 'ready' | 'unlinked' | 'unconfigured' | 'restricted' | 'unavailable';
export interface TitlePeopleResponse extends TitlePeople {
  provider: string; status: PeopleStatus; title: LinkedPluginTitle | null;
}
export interface TitleMetadata {
  title: string; originalTitle?: string; overview?: string; genres: string[];
  year?: number; runtime?: number; rating?: number; certification?: string; poster?: string; backdrop?: string;
}
export interface TitleMetadataResponse {
  provider: string; status: PeopleStatus; title: LinkedPluginTitle | null; details: TitleMetadata | null;
}
export interface MetadataLookupQuery { title: string; type?: MediaType }
export interface MetadataLookupResponse {
  provider: string; status: Exclude<PeopleStatus, 'unlinked'>; mediaId?: string; poster?: string;
}
export interface PersonWorksResponse {
  provider: string; status: PeopleStatus; title: LinkedPluginTitle | null;
  person: PersonCredit | null; items: DiscoveryItem[]; truncated: boolean;
}

/** Short-form discovery uses official trailers; never writes episode progress. */
export interface ShortsItem {
  key: string; kind: MetadataKind; tmdbId: number; title: string; category?: ShortsCategory;
  poster?: string; overview?: string; year?: number;
  mediaId?: string; href: string; reason: 'personal' | 'popular';
}
export interface ShortsFeed {
  status: 'ready' | 'disabled' | 'restricted' | 'unconfigured' | 'unavailable';
  items: ShortsItem[]; nextCursor: string | null;
}

export interface ScheduleQuery {kind:'movie'|'tv';date:string}
export interface ScheduleItem {id:string;title:string;date:string;time:string|null;detail:string}
export interface ScheduleResponse {provider:'tmdb'|'tvmaze';date:string;status:'ready'|'restricted'|'unconfigured'|'unavailable';items:ScheduleItem[];truncated:boolean}

export interface WatchlistNewsEvent {mediaId:string;title:string;date:string;kind:'release'|'episode';detail:string}
export interface WatchlistNews {provider:'tmdb';status:'ready'|'restricted'|'unconfigured'|'unavailable';from:string;through:string;items:WatchlistNewsEvent[];unlinked:number;checked:number;truncated:boolean}
export interface BoxOfficeResponse {provider:'kobis';period:'day'|'week';from:string;through:string;status:'ready'|'restricted'|'unconfigured'|'unavailable';items:Array<{id:string;title:string;rank:number;audience:number;totalAudience:number;change:number|null;isNew:boolean}>}
/** Reviews are public provider data; article snippets are not verified viewer ratings. */
export type ReviewProvider = 'tmdb' | 'anilist';
export interface ReviewCandidate { id:string; title:string; alternative:string; year:number|null; format:string; }
/** language describes title/excerpt. translated=true means they were machine-translated to Korean; url is always the original. */
export interface ReviewItem { title:string; excerpt:string; author:string; date:string; url:string; kind:'article'|'review'; language:'unknown'|'en'|'ko'; translated?:boolean; }
export interface ReviewResponse { mediaId:string; provider:ReviewProvider; status:'ready'|'select'|'unconfigured'|'unlinked'|'restricted'|'unavailable'; query:string; items:ReviewItem[]; candidates:ReviewCandidate[]; }
