import test from 'node:test';
import assert from 'node:assert/strict';
import type { MediaCard } from '@moa/shared';

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
} });
const { cardState, linkedCard } = await import('../src/features/title/card-preview.js');

const card = (id: string) => ({ id, title: `Title ${id}`, kind: 'series' } as unknown as MediaCard);

test('history holds only a reference, readable by the profile that opened it', () => {
  store.set('moa.profile', 'adult');
  const opened = card('a');
  const state = cardState(opened);
  assert.deepEqual(Object.keys(state), ['cardRef']);
  assert.equal(JSON.stringify(state).includes('Title a'), false);
  assert.equal(linkedCard(structuredClone(state)), opened);
  assert.equal(cardState(opened).cardRef, state.cardRef, 'one card keeps one reference across renders');

  store.set('moa.profile', 'kid');
  assert.equal(linkedCard(state), undefined, 'going back after a profile switch shows nothing of the previous profile');
  store.set('moa.profile', 'adult');
  assert.equal(linkedCard(state), undefined, 'a switch drops every held card, also for a return to the first profile');
});

test('no profile or an unknown reference gives no card', () => {
  store.delete('moa.profile');
  assert.deepEqual(cardState(card('b')), {});
  store.set('moa.profile', 'adult');
  assert.equal(linkedCard({ cardRef: 'missing' }), undefined);
  assert.equal(linkedCard(null), undefined);
  assert.equal(linkedCard({ card: card('c') }), undefined, 'old history entries with a full card are ignored');
});
