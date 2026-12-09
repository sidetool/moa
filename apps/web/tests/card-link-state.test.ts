import test from 'node:test';
import assert from 'node:assert/strict';
import type { MediaCard } from '@moa/shared';

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => { store.set(key, value); },
  removeItem: (key: string) => { store.delete(key); },
}, window: new EventTarget() });
const { cardState, linkedCard, clearLinkedCards } = await import('../src/features/title/card-preview.js');
const { setCurrentProfileId } = await import('../src/lib/current-profile.js');
const storageEvent = (key: string | null) => Object.assign(new Event('storage'), { key });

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

test('another tab switching the profile stops cards drawn here from being handed on', () => {
  setCurrentProfileId('adult');
  const drawn = card('d');
  const before = cardState(drawn);
  store.set('moa.profile', 'kid');
  (globalThis as unknown as { window: EventTarget }).window.dispatchEvent(storageEvent('moa.profile'));
  assert.equal(linkedCard(before), undefined);
  assert.deepEqual(cardState(drawn), {}, 'a stale banner clicked after the switch gets no reference');
  setCurrentProfileId('kid');
  const fresh = card('e');
  assert.equal(linkedCard(cardState(fresh)), fresh, 'picking a profile in this tab hands cards on again');
});

test('a profile edit drops held cards', () => {
  setCurrentProfileId('adult');
  const state = cardState(card('f'));
  clearLinkedCards();
  assert.equal(linkedCard(state), undefined);
});

test('a kids, PIN or lock change saved in another tab stops this tab handing on what it shows', () => {
  setCurrentProfileId('adult');
  const drawn = card('g');
  const state = cardState(drawn);
  (globalThis as unknown as { window: EventTarget }).window.dispatchEvent(storageEvent('moa.profileRules'));
  assert.equal(linkedCard(state), undefined);
  assert.deepEqual(cardState(drawn), {});
  setCurrentProfileId('adult');
  assert.equal(linkedCard(cardState(card('h'))) !== undefined, true, 'picking the profile again resumes');
});
