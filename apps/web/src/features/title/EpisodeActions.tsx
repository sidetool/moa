import { Check, CheckCheck, ListChecks, MoreHorizontal, Undo2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useIsMutating } from '@tanstack/react-query';
import type { Episode, WatchStatusUpdate } from '@moa/shared';
import { useWatchStatus } from '../../api/watch-status';
import { ActionMenu, ActionMenuItem, ActionMenuLabel, ActionMenuNote } from '../../components/ui';
import { currentProfileId } from '../../lib/api';

type Action = { key: string; label: string; icon: ReactNode; update: WatchStatusUpdate };
type Props = { mediaId: string; episode: Episode; season: number; seasonLabel: string; seasonEpisodes: Episode[] };

/**
 * Per-episode "더 보기": mark this episode, everything up to it, or the whole season as watched or not.
 * Choices follow the current state, so a partly watched season offers both directions explicitly.
 * Closed rows render only the button; the season is read when its menu opens.
 */
export function EpisodeActions(props: Props) {
  const [open, setOpen] = useState(false);
  const title = props.episode.name ? `${props.episode.number}화 · ${props.episode.name}` : `${props.episode.number}화`;
  // A plain stop, not data-remote-secondary: episode rows are not cards, so the remote reaches it with Right.
  return <ActionMenu label={`${title} 더 보기`} menuLabel={title} open={open} className="icon-btn-s episode-more" icon={<MoreHorizontal size={20} />}
    onOpen={() => setOpen(true)} onClose={() => setOpen(false)}>
    {open && <EpisodeMenuItems {...props} onDone={() => setOpen(false)} />}
  </ActionMenu>;
}

function EpisodeMenuItems({ mediaId, episode, season, seasonLabel, seasonEpisodes, onDone }: Props & { onDone: () => void }) {
  const status = useWatchStatus(mediaId);
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState('');
  // A change started in an earlier opening may still be on its way; wait for it instead of sending another,
  // and never let its reply close this opening.
  const earlier = useIsMutating({ mutationKey: ['watch-status', currentProfileId(), mediaId] }) > 0 && running === null;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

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
    if (running || earlier) return;
    setRunning(action.key);
    setError('');
    try {
      await status.mutateAsync(action.update);
      if (mounted.current) onDone();
    } catch (cause) {
      if (mounted.current && !(cause instanceof DOMException && cause.name === 'AbortError')) setError('시청 표시를 바꾸지 못했어요. 다시 시도해 주세요.');
    } finally {
      if (mounted.current) setRunning(null);
    }
  };
  const item = (action: Action) => <ActionMenuItem key={action.key} icon={action.icon} busy={running === action.key} disabled={running !== null || earlier}
    onSelect={() => void run(action)}>{action.label}</ActionMenuItem>;

  return <>
    {actions.map(item)}
    {seasonActions.length > 0 && <ActionMenuLabel>{seasonLabel}</ActionMenuLabel>}
    {seasonActions.map(item)}
    {error && <ActionMenuNote>{error}</ActionMenuNote>}
  </>;
}
