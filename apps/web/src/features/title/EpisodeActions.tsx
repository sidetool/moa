import { Check, CheckCheck, ListChecks, MoreHorizontal, Undo2 } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Episode, WatchStatusUpdate } from '@moa/shared';
import { useWatchStatus } from '../../api/watch-status';
import { Button } from '../../components/ui';
import { keepTabInDialog } from '../../lib/dialog-focus';
import { remoteKey } from '../../lib/remote';

type Action = { key: string; label: string; icon: ReactNode; update: WatchStatusUpdate };

/**
 * Per-episode "더 보기": mark this episode, everything up to it, or the whole season as watched or not.
 * Choices follow the current state, so a partly watched season offers both directions explicitly.
 * Closed rows render only the trigger; the season is read when a menu opens.
 */
export function EpisodeActions(props: { mediaId: string; episode: Episode; season: number; seasonLabel: string; seasonEpisodes: Episode[] }) {
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // A plain stop, not data-remote-secondary: episode rows are not cards, so the remote reaches it with Right.
  const title = props.episode.name ? `${props.episode.number}화 · ${props.episode.name}` : `${props.episode.number}화`;
  return <>
    <button ref={opener} type="button" className="icon-btn icon-btn-s episode-more" aria-haspopup="dialog"
      aria-label={`${title} 더 보기`} title="더 보기" onClick={() => setOpen(true)}><MoreHorizontal size={20} /></button>
    {open && <EpisodeActionsDialog {...props} title={title} opener={opener} onClose={() => setOpen(false)} />}
  </>;
}

function EpisodeActionsDialog({ mediaId, episode, season, seasonLabel, seasonEpisodes, title, opener, onClose }: {
  mediaId: string; episode: Episode; season: number; seasonLabel: string; seasonEpisodes: Episode[];
  title: string; opener: RefObject<HTMLButtonElement | null>; onClose: () => void;
}) {
  const status = useWatchStatus(mediaId);
  const dialog = useRef<HTMLDialogElement>(null);
  const saving = useRef(false);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState('');
  const titleId = useId();

  useEffect(() => {
    const element = dialog.current!, trigger = opener.current;
    element.showModal();
    return () => {
      element.close();
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [opener]);

  const close = () => { if (!saving.current) onClose(); };

  // The season arrives in its real order, so "여기까지" holds however the list is sorted on screen.
  const throughHere = seasonEpisodes.slice(0, seasonEpisodes.findIndex(item => item.id === episode.id) + 1);
  const actions: Action[] = [];
  if (!episode.progress?.completed) actions.push({ key: 'watched', label: '본 회차로 표시', icon: <Check size={18} />, update: { scope: 'episode', episodeId: episode.id, watched: true } });
  if (episode.progress) actions.push({ key: 'unwatched', label: '안 본 회차로 표시', icon: <Undo2 size={18} />, update: { scope: 'episode', episodeId: episode.id, watched: false } });
  if (throughHere.length > 1 && throughHere.some(item => !item.progress?.completed)) {
    actions.push({ key: 'through', label: '여기까지 봤어요', icon: <ListChecks size={18} />, update: { scope: 'season', season, throughEpisodeId: episode.id } });
  }
  const seasonActions: Action[] = [];
  if (seasonEpisodes.length > 1) {
    if (seasonEpisodes.some(item => !item.progress?.completed)) seasonActions.push({ key: 'season-watched', label: '모두 본 회차로 표시', icon: <CheckCheck size={18} />, update: { scope: 'season', season } });
    if (seasonEpisodes.some(item => item.progress)) seasonActions.push({ key: 'season-unwatched', label: '모두 안 본 회차로 표시', icon: <Undo2 size={18} />, update: { scope: 'season', season, watched: false } });
  }

  const run = async (action: Action) => {
    if (saving.current) return;
    saving.current = true;
    setRunning(action.key);
    setError('');
    try {
      await status.mutateAsync(action.update);
      saving.current = false;
      onClose();
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === 'AbortError')) setError('시청 표시를 바꾸지 못했어요. 다시 시도해 주세요.');
    } finally {
      saving.current = false;
      setRunning(null);
    }
  };

  const button = (action: Action) => <Button key={action.key} icon={action.icon} aria-disabled={running !== null || undefined} aria-busy={running === action.key || undefined}
    onClick={() => void run(action)}>{action.label}</Button>;

  return <dialog ref={dialog} className="confirm-dialog continue-actions-dialog" aria-modal="true" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      keepTabInDialog(event);
      if (remoteKey(event.nativeEvent) === 'Back') { event.preventDefault(); event.stopPropagation(); close(); }
    }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) close();
    }}>
    <header className="sheet-head"><h2 id={titleId}>{title}</h2></header>
    <div className="confirm-dialog-body continue-actions">
      {actions.map(button)}
      {seasonActions.length > 0 && <p className="episode-actions-label">{seasonLabel}</p>}
      {seasonActions.map(button)}
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
    <footer className="sheet-foot"><Button aria-disabled={running !== null || undefined} onClick={close}>닫기</Button></footer>
  </dialog>;
}
