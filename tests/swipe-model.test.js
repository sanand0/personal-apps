import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FILTERS, cardKey, project } from '../swipe/model.js';

const card = { id: 'c1', question: 'Which?', a: 'A', b: 'B', rev: 'r1' };
let n = 0;
const event = (op, minute, extra = {}) =>
  ({ id: `e${++n}`, device: 'd', op, snapshot: card, time: `2026-12-08T10:${String(minute).padStart(2, '0')}:00Z`, ...extra });
const entryOf = (...events) => project({ events, pending: [], device: 'd' }).byCard.get(cardKey(card));
const now = Date.parse('2026-12-08T10:30:00Z');

test('skip sets a card aside: no longer pending, but just resolved', () => {
  const entry = entryOf(event('skip', 1));
  assert.equal(entry.skipped, true);
  assert.equal(entry.option, undefined);
  assert.equal(FILTERS.pending(entry), false);
  assert.equal(FILTERS.recent(entry, now), true);
});

test('the latest of vote, skip and undecide wins', () => {
  assert.equal(entryOf(event('skip', 1), event('vote', 2, { option: 'b' })).option, 'b');
  assert.equal(entryOf(event('vote', 1, { option: 'a' }), event('skip', 2)).skipped, true);
  const cleared = entryOf(event('skip', 1), event('undecide', 2));
  assert.equal(cleared.skipped, false);
  assert.equal(FILTERS.pending(cleared), true);
});

test('undoing a skip makes the card pending again', () => {
  const skip = event('skip', 1);
  assert.equal(FILTERS.pending(entryOf(skip, event('undo', 2, { target: skip.id }))), true);
});

test('browse keeps a matching or just-acted-on card, else moves to the next match or none', async () => {
  const { browse } = await import('../swipe/model.js');
  const deck = ['a', 'b', 'c', 'd'].map((id) => ({ id, question: id, a: '1', b: '2' }));
  const only = (...ids) => (card) => ids.includes(card.id);
  const key = (id) => cardKey(deck.find((card) => card.id === id));
  assert.equal(browse(deck, only('b', 'c'), key('b')).active.id, 'b');
  assert.equal(browse(deck, only('a', 'd'), key('b')).active.id, 'd', 'next match from here on');
  assert.equal(browse(deck, only('a'), key('c')).active.id, 'a', 'wraps around');
  assert.equal(browse(deck, only('a'), key('c'), true).active.id, 'c', 'anchored after acting on it');
  assert.equal(browse(deck, only(), key('c')).active, undefined, 'empty filter shows no card');
});

test('a prediction is scored against the first vote, not a later change or a skip', async () => {
  const { accuracy, scored } = await import('../swipe/model.js');
  const prediction = { option: 'a', confidence: 0.8, reason: 'Quicker win' };
  const guessed = { ...card, prediction };
  const vote = (minute, option, snapshot = guessed) => event('vote', minute, { option, snapshot });
  assert.equal(scored(entryOf(event('skip', 1, { snapshot: guessed }))), undefined, 'a skip is not scored');
  assert.equal(scored(entryOf(vote(1, 'b', card))), undefined, 'no guess, no score');
  const changed = entryOf(vote(1, 'b'), vote(2, 'a'));
  assert.deepEqual(scored(changed), { ...prediction, chose: 'b', hit: false });
  const undone = vote(1, 'b');
  assert.equal(scored(entryOf(undone, event('undo', 2, { target: undone.id }), vote(3, 'a'))).hit, true, 'an undone tap is not the first vote');
  assert.deepEqual(accuracy([changed, entryOf(vote(1, 'a')), entryOf(event('skip', 1))]), { count: 2, hits: 1, expected: 1.6 });
});
