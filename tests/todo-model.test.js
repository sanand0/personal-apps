import test from 'node:test';
import assert from 'node:assert/strict';
import { displayText, filterSort, inState, parseMeta, project, source, splitCapture, withCaptureDate } from '../todo/model.js';

test('display text moves the priority and date prefix into pills', () => {
  assert.equal(displayText({ text: 'P2: By 11 Dec 2026? Check with Manju.' }), 'Check with Manju.');
  assert.equal(displayText({ text: 'On 21 Dec 2026. Type "Review".' }), 'Type "Review".');
  assert.equal(displayText({ text: '11 Dec 2026. Update AI Builders.' }), 'Update AI Builders.');
  assert.equal(displayText({ text: '#SKIP Not mine. P2: 10 Dec 2026. Explore', skip: 'SKIP', reason: 'Not mine' }), 'Explore');
});

test('meta parsing matches the server for common forms', () => {
  assert.deepEqual(parseMeta('P1: By 14 Dec 2026? @Codex #Script Do it'),
    { priority: 1, by: '2026-12-14', estimated: true, tags: ['Script'], agents: ['Codex'], mentions: ['Codex'] });
  assert.deepEqual(parseMeta('On 3 Jan 2027 09:30. Call'), { on: '2027-01-03', at: '09:30' });
});

test('capture adds today unless a date or priority leads', () => {
  assert.equal(withCaptureDate('Buy milk', '2026-12-11'), '11 Dec 2026. Buy milk');
  assert.equal(withCaptureDate('By 12 Dec 2026. Pay', '2026-12-11'), 'By 12 Dec 2026. Pay');
  assert.equal(withCaptureDate('P1: Pay\n- detail', '2026-12-11'), 'P1: 11 Dec 2026. Pay\n- detail');
  assert.equal(withCaptureDate('P2: On 14 Dec 2026 09:30. Call', '2026-12-11'), 'P2: On 14 Dec 2026 09:30. Call');
  assert.deepEqual(splitCapture('- a\n  - a1\n- b'), ['a\n  - a1', 'b']);
  assert.deepEqual(splitCapture('one line'), ['one line']);
});

test('editor source keeps details relative to the item', () => {
  assert.equal(source({ text: 'Task', indent: 2, body: '    - one\n      - two\n' }), 'Task\n- one\n  - two');
});

test('offline projection shows completions, adds and moves before the server answers', () => {
  const state = { rev: 'r', items: [
    { id: 'a', fp: 'a', text: 'A', state: ' ', section: 'queue' },
    { id: 'b', fp: 'b', text: 'B', state: ' ', section: 'queue' },
  ] };
  const items = project(state, [
    { type: 'state', to: 'x', task: { id: 'a' } },
    { type: 'add', new: { id: 'c', text: '11 Dec 2026. C', section: 'queue' } },
  ], '2026-12-11');
  assert.equal(items.find((i) => i.id === 'a').section, 'done');
  assert.equal(items.filter((i) => i.section === 'queue')[0].id, 'c');
  assert.equal(state.items[0].state, ' ', 'server copy untouched');
});

test('filters never reorder unless asked', () => {
  const rows = [{ text: 'x', priority: 2, tags: ['Script'] }, { text: 'y', priority: 0, mentions: ['Codex'] }, { text: 'z', tags: ['Script'], agents: ['Codex'] }];
  assert.deepEqual(filterSort(rows, { sort: 'manual' }).map((r) => r.text), ['x', 'y', 'z']);
  assert.deepEqual(filterSort(rows, { tag: 'Script' }).map((r) => r.text), ['x', 'z']);
  assert.deepEqual(filterSort(rows, { at: 'Codex' }).map((r) => r.text), ['y', 'z']);
  assert.deepEqual(filterSort(rows, { tag: 'Script', at: 'Codex' }).map((r) => r.text), ['z']);
  assert.deepEqual(filterSort(rows, { sort: 'priority' }).map((r) => r.text), ['y', 'z', 'x']);
});

test('states: a future capture date defers a task out of Open until that day', () => {
  const t = '2026-12-18';
  const rows = {
    todo: { state: ' ', section: 'queue', captured: '2026-12-18' },
    later: { state: ' ', section: 'queue', captured: '2026-12-20' },
    started: { state: '>', section: 'inbox', captured: '2026-12-01' },
    partial: { state: '.', section: 'done' },
    late: { state: ' ', section: 'queue', by: '2026-12-17' },
    guess: { state: ' ', section: 'queue', by: '2026-12-17', estimated: true },
    old: { state: ' ', section: 'queue', captured: '2026-11-01', expired: true },
    skipped: { state: ' ', section: 'done', skip: 'SKIP' },
    done: { state: 'x', section: 'done', captured: '2026-12-20' },
  };
  const names = (state, today = t) => Object.keys(rows).filter((k) => inState(rows[k], state, today));
  assert.deepEqual(names('open'), ['todo', 'started', 'late', 'guess']);
  assert.deepEqual(names('pending'), ['todo', 'late', 'guess']);
  assert.deepEqual(names('started'), ['started']);
  assert.deepEqual(names('partial'), ['partial']);
  assert.deepEqual(names('overdue'), ['late']);
  assert.deepEqual(names('deferred'), ['later']);
  assert.deepEqual(names('expired'), ['old']);
  assert.deepEqual(names('skipped'), ['skipped']);
  assert.deepEqual(names('completed'), ['done']);
  assert.ok(names('open', '2026-12-20').includes('later'));
});

test('one date: due, priority and mentions edit the prefix like the server', async () => {
  const { setDue, setPriority, setMention, splitPrefix } = await import('../todo/model.js');
  assert.equal(setDue('P2: By 11 Dec 2026? Check with Manju.', { kind: 'on', date: '2026-12-13', at: '08:00' }), 'P2: On 13 Dec 2026 08:00. Check with Manju.');
  assert.equal(setDue('By 14 Dec 2026? Update AI.', { kind: null, captured: '2026-12-11' }), '11 Dec 2026. Update AI.');
  // Start sets the plain date, which defers the task while it is in the future.
  assert.equal(setDue('P2: 11 Dec 2026. Update AI.', { kind: 'start', date: '2026-12-20' }), 'P2: 20 Dec 2026. Update AI.');
  assert.equal(setDue('On 13 Dec 2026 08:00. Update AI.', { kind: 'start', date: '2026-12-20' }), '20 Dec 2026. Update AI.');
  assert.equal(setPriority('11 Dec 2026. Update AI.', 1), 'P1: 11 Dec 2026. Update AI.');
  assert.equal(setMention('P1: 11 Dec 2026. Update AI.', { add: 'Pi' }), 'P1: 11 Dec 2026. @Pi Update AI.');
  assert.equal(splitPrefix('#SKIP Not mine. P2: 10 Dec 2026. @Claude x').skip, '#SKIP Not mine. ');
});

test('reopening keeps a task where it was', async () => {
  const { project } = await import('../todo/model.js');
  const state = { rev: 'r', today: '2026-12-11', items: [
    { key: 'a', id: 'a', state: ' ', section: 'queue', text: 'A' },
    { key: 'b', id: 'b', state: ' ', section: 'queue', text: 'B' },
    { key: 'c', id: 'c', state: ' ', section: 'queue', text: 'C' }] };
  const t = (o) => ({ id: o.type + Math.random(), time: '2026-12-11T10:00:00Z', task: { id: 'b' }, ...o });
  const out = project(state, [t({ type: 'state', to: 'x' }), t({ type: 'state', to: ' ', after_key: 'a' })]);
  assert.deepEqual(out.filter((i) => i.section === 'queue').map((i) => i.id), ['a', 'b', 'c']);
});

test('#RESULT: read, set, replace and clear at the end of the task line', async () => {
  const { resultOf, setResult } = await import('../todo/model.js');
  const t = 'P1: By 11 Dec 2026. #PREP AI tools search.';
  assert.equal(resultOf(t), '');
  assert.equal(setResult(t, 'Messaged Vikram'), 'P1: By 11 Dec 2026. #PREP AI tools search. #RESULT Messaged Vikram');
  assert.equal(resultOf(setResult(t, 'Messaged Vikram')), 'Messaged Vikram');
  assert.equal(setResult(setResult(t, 'A'), 'B'), t + ' #RESULT B');
  assert.equal(setResult(setResult(t, 'A'), ''), t);
});

test('an undone change still in the outbox shows as if it never happened; a quiet undo restores the old state', async () => {
  const { project } = await import('../todo/model.js');
  const state = { rev: 'r', today: '2026-12-11', items: [{ key: 'a', id: 'a', state: ' ', section: 'queue', text: 'A' }] };
  const done = { id: 'o1', type: 'state', to: 'x', task: { id: 'a' }, time: '2026-12-11T10:00:00Z' };
  const quiet = { id: 'o2', type: 'undo', target: 'o1', quiet: true, task: { id: 'a' }, restore: { state: ' ', section: 'queue' } };
  assert.deepEqual(project(state, [done, quiet]).map((i) => [i.state, i.section]), [[' ', 'queue']]);
  const sent = { ...state, items: [{ ...state.items[0], state: 'x', section: 'done', done: '2026-12-11' }] };
  assert.deepEqual(project(sent, [quiet]).map((i) => [i.state, i.section, i.done]), [[' ', 'queue', undefined]]);
});

test('search: relevance ranks the task line above its details; filters and sorts work on the result', async () => {
  const { byRelevance, matches } = await import('../todo/model.js');
  const all = [
    { id: 'body', state: ' ', section: 'queue', text: 'Plan talk', body: 'about AI agents' },
    { id: 'part', state: ' ', section: 'queue', text: 'Send email to subagents about RAIN' },
    { id: 'start', state: 'x', section: 'done', text: 'Aim agentsmith', tags: ['Work'] },
    { id: 'apart', state: ' ', section: 'queue', text: 'P2: Agents for AI', priority: 2, tags: ['Work'] },
    { id: 'phrase', state: ' ', section: 'queue', text: 'P0: #AI agents demo', priority: 0 },
  ];
  const ids = (rows) => rows.map((i) => i.id);
  const found = all.filter((i) => matches(i, ['ai', 'agents']));
  assert.deepEqual(ids(byRelevance(found, ['ai', 'agents'])), ['phrase', 'apart', 'start', 'part', 'body']);
  assert.deepEqual(ids(byRelevance(all, ['agents'])), ['apart', 'phrase', 'start', 'part', 'body']);
  assert.deepEqual(ids(all), ['body', 'part', 'start', 'apart', 'phrase'], 'the input keeps its order');
  const ranked = byRelevance(all, ['agents']);
  assert.deepEqual(ids(filterSort(ranked, { sort: 'relevance' })), ids(ranked));
  assert.deepEqual(ids(filterSort(ranked, { sort: 'priority' })), ['phrase', 'start', 'part', 'body', 'apart'], 'ties stay by relevance');
  assert.deepEqual(ids(filterSort(ranked, { tag: 'Work', sort: 'relevance' })), ['apart', 'start']);
  assert.equal(all.filter((i) => inState(i, '', '2026-12-30')).length, all.length, 'any state');
});

test('subtasks: projection keeps completed/skipped subtasks under parent, syncs parent changes, and indents/promotes', async () => {
  const { isDeferred, isOpen, keyOf, matches } = await import('../todo/model.js');
  const state = {
    rev: 'r', today: '2026-12-18', items: [
      { key: 'p1', id: 'p1', fp: 'p1', state: ' ', section: 'inbox', indent: 2, text: 'Quarterly planning' },
      { key: 's1', id: 's1', fp: 's1', state: ' ', section: 'inbox', indent: 4, parent: 'p1', parent_text: 'Quarterly planning', parent_open: true, text: 'Draft roadmap' },
      { key: 's2', id: 's2', fp: 's2', state: ' ', section: 'inbox', indent: 4, parent: 'p1', parent_text: 'Quarterly planning', parent_open: true, text: 'Review budget' },
      { key: 'p2', id: 'p2', fp: 'p2', state: ' ', section: 'inbox', indent: 2, text: 'Standalone task' },
    ],
  };
  // Search matches across parent title + subtask title.
  assert.equal(matches(state.items[1], ['quarterly', 'roadmap']), true);
  // Completing and skipping subtasks keeps them in inbox under p1; adding a subtask inserts beneath p1; indenting p2 nests under p1.
  let out = project(state, [
    { id: 'o1', type: 'state', to: 'x', task: { id: 's1' } },
    { id: 'o2', type: 'skip', reason: 'Later', task: { id: 's2' } },
    { id: 'o3', type: 'add', new: { id: 's3', text: 'New sub', section: 'inbox', parent: { id: 'p1' } } },
    { id: 'o4', type: 'move', section: 'inbox', parent: { id: 'p1' }, task: { id: 'p2' } },
  ], '2026-12-18');
  assert.equal(out.find((i) => i.id === 's1').section, 'inbox');
  assert.equal(out.find((i) => i.id === 's1').state, 'x');
  assert.equal(out.find((i) => i.id === 's2').skip, 'SKIP');
  assert.deepEqual(out.filter((i) => i.parent === 'p1').map((i) => i.id), ['s3', 's1', 's2', 'p2']);
  // Promoting s2 after p1 places it right after p1's subtasks as a main task (indent 2).
  out = project({ rev: 'r', items: out }, [{ id: 'o5', type: 'move', section: 'inbox', after: { id: 'p1' }, task: { id: 's2' } }], '2026-12-18');
  assert.deepEqual(out.map((i) => [i.id, i.parent || null, i.indent]), [
    ['p1', null, 2], ['s3', 'p1', 4], ['s1', 'p1', 4], ['p2', 'p1', 4], ['s2', null, 2],
  ]);
  // Completing the parent marks children parent_open=false and moves the whole subtree to done; deferring parent defers undated subtasks.
  const doneOut = project(state, [{ id: 'o6', type: 'state', to: 'x', task: { id: 'p1' } }], '2026-12-18');
  assert.equal(isOpen(doneOut.find((i) => i.id === 's1')), false);
  assert.equal(doneOut.find((i) => i.id === 's1').section, 'done');
  const defOut = project(state, [{ id: 'o7', type: 'due', kind: 'start', date: '2026-12-25', task: { id: 'p1' } }], '2026-12-18');
  assert.equal(isDeferred(defOut.find((i) => i.id === 's1'), '2026-12-18'), true);
  assert.equal(keyOf({ fp: 'abc', parent: 'p1' }), 'fp:p1:abc');
});
