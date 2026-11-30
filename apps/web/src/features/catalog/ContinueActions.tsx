import { EyeOff, Info, MoreHorizontal, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { MediaCard } from '@moa/shared';
import { ActionMenu, ActionMenuItem, ActionMenuLink, ActionMenuNote, ConfirmDialog } from '../../components/ui';
import { ApiError } from '../../lib/api';

export type ContinueOperation = 'hide' | 'delete-history';
export type ContinueAction = (card: MediaCard, operation: ContinueOperation) => Promise<void>;

export function ContinueActions({ card, onAction }: { card: MediaCard; onAction: ContinueAction }) {
  const opener = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);
  const dismissed = useRef(false);
  // The card as it was when the menu opened: hide and delete act on that edition even if the row refreshes.
  const [selected, setSelected] = useState<MediaCard | null>(null);
  const open = selected !== null;
  // Each opening is its own session; a reply for an earlier one must not close or move a reopened menu.
  const generation = useRef(0);
  const [pending, setPending] = useState<ContinueOperation | null>(null);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  const close = () => {
    dismissed.current = true;
    setConfirmDelete(false);
    setSelected(null);
  };

  const apply = async (operation: ContinueOperation) => {
    if (saving.current || !selected) return;
    const target = selected, session = generation.current;
    const cardNode = opener.current?.closest('.card');
    const row = cardNode?.closest('.row');
    const next = cardNode?.nextElementSibling?.querySelector<HTMLElement>('.card-frame')
      ?? cardNode?.previousElementSibling?.querySelector<HTMLElement>('.card-frame');
    const rows = [...(row?.closest('.rows')?.querySelectorAll('.row') ?? [])];
    const nextRow = row && rows.slice(rows.indexOf(row) + 1).find(item => item.querySelector('.row-track a'))?.querySelector<HTMLElement>('.row-track a');
    const home = row?.closest('.home');
    const tab = home?.querySelector<HTMLElement>('.section-chips .is-active') ?? home?.querySelector<HTMLElement>('.section-chips a');
    const main = row?.closest('main');
    saving.current = true;
    setPending(operation);
    setError('');
    try {
      await onAction(target, operation);
      if (dismissed.current || session !== generation.current) return;
      setConfirmDelete(false);
      setSelected(null);
      // The query cache can remove the whole row. Keep the remote in the same browsing area.
      requestAnimationFrame(() => {
        if (document.querySelector('dialog[open], [role="menu"]')) return;
        const target = [next, nextRow, tab, main?.querySelector<HTMLElement>('a[href],button:not(:disabled)')].find(node => node?.isConnected);
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
    } catch (cause) {
      if (session !== generation.current) return;
      setError(cause instanceof ApiError && cause.code === 'continue-group-changed'
        ? '작품 묶음이 바뀌었어요. 카드를 다시 선택해 주세요.'
        : operation === 'hide' ? '숨기지 못했어요. 다시 시도해 주세요.' : '시청 기록을 삭제하지 못했어요. 다시 시도해 주세요.');
    } finally {
      saving.current = false;
      setPending(null);
    }
  };

  return <>
    <ActionMenu label={`${card.title} 더 보기`} menuLabel={card.title} open={open} triggerRef={opener} icon={<MoreHorizontal size={18} />}
      triggerProps={{ 'data-remote-secondary': true }}
      onOpen={() => { generation.current++; dismissed.current = false; setError(''); setConfirmDelete(false); setSelected(card); }} onClose={close}>
      <ActionMenuLink icon={<Info size={18} />} to={`/title/${encodeURIComponent((selected ?? card).id)}`} onSelect={close}>상세 정보</ActionMenuLink>
      <ActionMenuItem icon={<EyeOff size={18} />} busy={pending === 'hide'} disabled={pending !== null} onSelect={() => void apply('hide')}>홈 이어보기에서 숨기기</ActionMenuItem>
      <ActionMenuItem icon={<Trash2 size={18} />} disabled={pending !== null} onSelect={() => { if (!saving.current) { setError(''); setConfirmDelete(true); } }}>시청 기록 삭제</ActionMenuItem>
      {!confirmDelete && error && <ActionMenuNote>{error}</ActionMenuNote>}
    </ActionMenu>
    {selected && confirmDelete && <ConfirmDialog title="시청 기록을 삭제할까요?" confirmLabel="삭제" busy={pending === 'delete-history'}
      onClose={() => { setConfirmDelete(false); setError(''); }} onConfirm={() => void apply('delete-history')}>
      <p>‘{selected.title}’{selected.groupId ? '에서 현재 이어보는 판본의' : '의'} 모든 회차 기록과 이어보기 위치를 삭제해요.</p>
      {error && <p className="settings-error" role="alert">{error}</p>}
    </ConfirmDialog>}
  </>;
}
