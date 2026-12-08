import { browse, cardKey, empty, project } from './model.js';
import { db, mediaUrl, sync } from './sync.js';
import { element, markdown, reference } from './markdown.js';

const $ = (id) => document.getElementById(id);
const content = $('content');
const dialog = $('comment');
let state, view, active, editing, position, currentKey, busy = false, syncing = false;
let syncError = '', timer, backoff = 3000;
const registration = navigator.serviceWorker?.register('/swipe/sw.js', { type: 'module' }).catch(() => null);
if (location.protocol === 'https:' && location.port === '8443') {
  $('home-link').href = `https://${location.hostname}/`;
}

const theme = localStorage.getItem('swipe-theme');
if (theme) document.documentElement.dataset.theme = theme;
$('theme').onclick = () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'light' : 'dark';
  localStorage.setItem('swipe-theme', document.documentElement.dataset.theme);
};

function preferences() {
  const hash = new URLSearchParams(location.hash.slice(1));
  return { page: hash.get('view') === 'history' ? 'history' : 'queue', category: hash.get('category') ?? '', pending: hash.has('pending') };
}

function navigate(changes) {
  const { page, category, pending } = { ...preferences(), ...changes };
  const hash = new URLSearchParams();
  if (page === 'history') hash.set('view', page);
  if (category) hash.set('category', category);
  if (pending) hash.set('pending', '1');
  history.replaceState(null, '', hash.size ? '#' + hash : location.pathname + location.search);
  render();
}

function button(label, action, key, className = '') {
  const control = element('button', label, className);
  control.type = 'button';
  control.onclick = action;
  if (key) control.append(document.createTextNode(' '), element('kbd', key));
  return control;
}

function choiceButton(card, option, selected, label, className = '') {
  const control = button(label, () => act(card, 'vote', { option }), undefined, className);
  control.setAttribute('aria-pressed', String(selected === option));
  return control;
}

function voteButtons(card, selected) {
  const row = element('div', undefined, 'choices');
  for (const option of ['a', 'b']) row.append(choiceButton(card, option, selected, card[option], 'option'));
  return row;
}

function cardActions(card, entry, history = false) {
  const actions = element('div', undefined, 'actions');
  const choice = entry?.votes.at(-1)?.option;
  const clear = button('Undecide', () => act(card, 'undecide'));
  clear.disabled = !choice;
  actions.append(choiceButton(card, 'equal', choice, 'Equal'), clear,
    button(entry?.comments.at(-1)?.comment ? 'Edit comment' : 'Comment', () => comment(card), history ? undefined : 'C'),
    button(entry?.archived ? 'Unarchive' : 'Archive',
      () => act(card, entry?.archived ? 'unarchive' : 'archive'), history ? undefined : 'A'));
  return actions;
}

function move(direction) {
  if (preferences().page !== 'queue') return;
  const card = position[direction];
  if (!card) return;
  currentKey = cardKey(card);
  $('feedback').textContent = '';
  render();
}

function currentCard(card) {
  const entry = view.byCard.get(cardKey(card));
  const article = element('article', undefined, 'card');
  if (card.category) article.append(element('p', card.category, 'category'));
  article.append(element('h2', card.question));
  if (card.context || card.sources?.length || card.media?.length) {
    const details = element('details');
    details.append(element('summary', 'Context and sources'));
    if (card.context) details.append(markdown(card.context));
    for (const name of card.media ?? []) {
      const image = element('img');
      image.src = mediaUrl(card, name);
      image.alt = name;
      image.loading = 'lazy';
      details.append(image);
    }
    for (const source of card.sources ?? []) {
      details.append(element('p'));
      details.lastChild.append(reference(source, source));
    }
    article.append(details);
  }
  const choice = entry?.votes.at(-1)?.option;
  article.append(voteButtons(card, choice), cardActions(card, entry));
  if (choice && card.reveal) {
    const reveal = element('details');
    reveal.append(element('summary', 'After your choice'), markdown(card.reveal));
    article.append(reveal);
  }
  attachSwipe(article);
  return article;
}

function attachSwipe(article) {
  let start;
  article.onpointerdown = (event) => {
    if (event.pointerType === 'mouse' || !event.isPrimary || event.target.closest('a, summary, details')) return;
    start = { x: event.clientX, y: event.clientY };
  };
  article.onpointercancel = () => { start = undefined; article.style.removeProperty('translate'); };
  article.onpointermove = (event) => {
    if (start && Math.abs(event.clientX - start.x) > Math.abs(event.clientY - start.y)) {
      article.style.translate = `${Math.max(-75, Math.min(75, (event.clientX - start.x) / 2))}px`;
    }
  };
  article.onpointerup = (event) => {
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    article.onpointercancel();
    if (Math.abs(dx) > 65 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      // A drag beginning on an option must not turn into a click on release.
      const cancelClick = (click) => {
        click.preventDefault();
        click.stopImmediatePropagation();
      };
      article.addEventListener('click', cancelClick, { capture: true, once: true });
      setTimeout(() => article.removeEventListener('click', cancelClick, true), 0);
      move(dx > 0 ? 'next' : 'previous');
    }
  };
}

function buildHistory(category) {
  const entries = [...view.byCard.values()].filter((entry) => (!category || entry.snapshot.category === category)
    && (entry.choices.length || entry.comments.length || entry.archived || entry.skipped !== undefined));
  const fragment = document.createDocumentFragment();
  for (const entry of entries.sort((a, b) => b.position - a.position)) {
    const card = entry.snapshot;
    const present = state.cards.find((item) => item.id === card.id);
    const votes = entry.votes;
    const comments = entry.comments;
    const details = element('details', undefined, 'history-entry');
    details.dataset.card = cardKey(card);
    const summary = element('summary', card.question);
    const label = votes.at(-1)?.answer ?? (entry.choices.length ? 'Undecided' : comments.length ? 'Commented' : '');
    const summaryText = [entry.archived ? 'Archived' : '', label].filter(Boolean).join(' · ');
    summary.append(element('span', summaryText || 'Skipped', 'history-answer'));
    details.append(summary);
    if (!present || present.rev !== card.rev) details.append(element('p', 'Earlier card revision', 'status'));
    if (entry.choices.length > 1 || comments.length > 1) details.append(element('p', 'Concurrent edits', 'category'));
    for (const choice of entry.choices) details.append(element('p', choice.answer ?? 'Undecided'));
    for (const note of comments) if (note.comment) details.append(element('p', note.comment, 'history-comment'));
    details.append(voteButtons(card, votes.at(-1)?.option), cardActions(card, entry, true));
    fragment.append(details);
  }
  if (!entries.length) fragment.append(element('p', 'Your decisions and comments will appear here.', 'empty'));
  return fragment;
}

let contentKey;
function render() {
  const { page, category, pending: pendingOnly } = preferences();
  view = project(state);
  const current = $('category');
  const categories = [...new Set([...state.cards, ...[...view.byCard.values()].map((entry) => entry.snapshot)]
    .map((card) => card.category).filter(Boolean))].sort();
  current.replaceChildren(...['', ...categories].map((name) => {
    const option = element('option', name || 'All categories');
    option.value = name;
    return option;
  }));
  current.value = category;
  $('queue-tab').setAttribute('aria-pressed', String(page === 'queue'));
  $('history-tab').setAttribute('aria-pressed', String(page === 'history'));
  const cards = view.cards.filter((card) => !category || card.category === category);
  const remaining = cards.filter((card) => {
    const entry = view.byCard.get(cardKey(card));
    return !entry?.archived && !entry?.votes.length;
  }).length;
  position = browse(cards, view.byCard, currentKey, pendingOnly);
  if (page === 'queue' && position.active && currentKey !== cardKey(position.active)) {
    currentKey = cardKey(position.active);
    position = browse(cards, view.byCard, currentKey, pendingOnly);
  }
  active = page === 'queue' ? position.active : undefined;
  $('pending-only').hidden = page !== 'queue';
  $('pending-only').setAttribute('aria-pressed', String(pendingOnly));
  $('previous').hidden = $('next').hidden = page !== 'queue';
  $('previous').disabled = !position.previous;
  $('next').disabled = !position.next;
  const pending = state.pending.filter((event) => !event.acked).length;
  const syncLabel = syncing ? 'Syncing…' : syncError ? 'Waiting to sync' : pending ? `${pending} to sync` : state.etag ? 'Synced' : 'Connecting…';
  $('status').textContent = `${remaining} pending · ${syncLabel}`;
  $('warning').hidden = !state.warning && !syncError;
  $('warning').textContent = state.warning || syncError;
  $('undo').disabled = busy || !view.undo;
  $('sync').disabled = syncing;
  // Leave open details, focused inputs and scroll position intact during routine syncs.
  const nextKey = JSON.stringify([page, category, state.etag, state.head, state.events.at(-1)?.id,
    state.pending.map((event) => event.id), active && cardKey(active), pendingOnly]);
  if (nextKey === contentKey) return;
  contentKey = nextKey;
  if (page === 'history') {
    const opened = new Set([...content.querySelectorAll('details[open]')].map((node) => node.dataset.card));
    content.replaceChildren(buildHistory(category));
    for (const node of content.querySelectorAll('details')) node.open = opened.has(node.dataset.card);
  } else if (active) {
    content.replaceChildren(currentCard(active));
  } else {
    content.replaceChildren(element('p', state.etag ? (pendingOnly ? 'No pending decisions.' : 'No decisions in this view.') : 'Opening your deck…', 'empty'));
  }
}

async function act(card, op, fields = {}) {
  if (busy) return;
  busy = true;
  try {
    state = await db((latest) => {
      const event = { ...fields, id: crypto.randomUUID(), device: latest.device,
        seen: latest.cursor, basis: latest.head, op, snapshot: card, rev: card.rev, time: new Date().toISOString() };
      if (op === 'vote') event.answer = fields.option === 'equal' ? 'Equal' : card[fields.option];
      return { ...latest, pending: [...latest.pending, event] };
    });
    $('feedback').textContent = { vote: 'Choice saved', comment: 'Comment saved', undo: 'Undone',
      archive: 'Archived', unarchive: 'Unarchived', undecide: 'Choice cleared' }[op];
    globalThis.navigator.vibrate?.(12);
    queueSync(400);
    void registration?.then((reg) => reg?.sync?.register('swipe-outbox')).catch(() => {});
  } catch (error) {
    $('feedback').textContent = `Couldn’t save: ${error.message}`;
  } finally {
    busy = false;
    render();
  }
}

function comment(card) {
  editing = card;
  dialog.returnValue = '';
  $('note').value = view.byCard.get(cardKey(card))?.comments.at(-1)?.comment ?? '';
  dialog.showModal();
}
dialog.onclose = () => {
  if (dialog.returnValue === 'save') void act(editing, 'comment', { comment: $('note').value });
};

function undo() {
  if (view.undo) void act(view.undo.snapshot, 'undo', { target: view.undo.id });
}

function queueSync(delay = 0) {
  clearTimeout(timer);
  timer = setTimeout(runSync, delay);
}

async function runSync() {
  if (syncing) {
    queueSync(1000);
    return;
  }
  syncing = true;
  render();
  try {
    await sync();
    syncError = '';
    backoff = 3000;
    if ((await db()).pending.some((event) => !event.acked)) queueSync();
  } catch (error) {
    syncError = error.message;
    queueSync(backoff);
    backoff = Math.min(backoff * 2, 120000);
  } finally {
    syncing = false;
    state = await db();
    render();
  }
}

async function start() {
  state = await db((value) => value ?? empty());
  $('queue-tab').onclick = () => navigate({ page: 'queue' });
  $('history-tab').onclick = () => navigate({ page: 'history' });
  $('category').onchange = (event) => {
    currentKey = undefined;
    navigate({ category: event.target.value });
  };
  $('pending-only').onclick = () => navigate({ pending: !preferences().pending });
  $('previous').onclick = () => move('previous');
  $('next').onclick = () => move('next');
  $('undo').onclick = undo;
  $('sync').onclick = () => queueSync();
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => queueSync());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) queueSync(); });
  setInterval(() => { if (!document.hidden && !syncError) queueSync(); }, 30000);
  if (typeof BroadcastChannel === 'function') {
    new BroadcastChannel('swipe').onmessage = async () => { state = await db(); render(); };
  }
  document.addEventListener('keydown', (event) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || dialog.open ||
        event.target.closest('input, textarea, select, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key === 'u') return undo();
    if (!active) return;
    if (key === 'arrowleft' || key === 'arrowright') {
      event.preventDefault();
      move(key === 'arrowright' ? 'next' : 'previous');
    } else if (key === 'a') {
      event.preventDefault();
      void act(active, 'archive');
    } else if (key === '=') {
      event.preventDefault();
      void act(active, 'vote', { option: 'equal' });
    } else if (key === 'c') {
      event.preventDefault();
      comment(active);
    }
  });
  render();
  queueSync();
  void navigator.storage?.persist?.();
}

start().catch((error) => { content.textContent = `Couldn’t open local storage: ${error.message}`; });
