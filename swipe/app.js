import { FILTERS, browse, cardKey, empty, nextPending, project } from './model.js';
import { db, mediaUrl, sync } from './sync.js';
import { element, markdown, reference } from './markdown.js';

const $ = (id) => document.getElementById(id);
const content = $('content');
const motion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const inflight = [];
let state, view, position, cards = [], currentKey, pendingCard;
let saving = Promise.resolve(), syncing = false, syncError, timer, backoff = 3000, toastTimer, suppressClicks = 0;
const registration = navigator.serviceWorker?.register('/swipe/sw.js', { type: 'module' }).catch(() => null);
if (location.protocol === 'https:' && location.port === '8443') $('home-link').href = `https://${location.hostname}/`;

// "only" stops browsers' forced dark mode from re-darkening an explicit choice.
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme) root.dataset.theme = theme;
  document.querySelector('meta[name=color-scheme]').content = theme ? `only ${theme}` : 'light dark';
  const dark = theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  document.querySelector('meta[name=theme-color]').content = dark ? '#171b1a' : '#f4f0e7';
}
applyTheme(localStorage.getItem('swipe-theme'));
$('theme').onclick = () => {
  const current = document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  const theme = current === 'dark' ? 'light' : 'dark';
  localStorage.setItem('swipe-theme', theme);
  applyTheme(theme);
};

function preferences() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const filter = hash.get('filter') ?? (hash.has('pending') ? 'pending' : 'all');
  return { page: hash.get('view') === 'history' ? 'history' : 'queue', category: hash.get('category') ?? '',
    filter: filter in FILTERS ? filter : 'all' };
}

function navigate(changes) {
  const { page, category, filter } = { ...preferences(), ...changes };
  const hash = new URLSearchParams();
  if (page === 'history') hash.set('view', page);
  if (category) hash.set('category', category);
  if (filter !== 'all') hash.set('filter', filter);
  history.replaceState(null, '', hash.size ? '#' + hash : location.pathname + location.search);
  render();
}

function button(label, action, className = '') {
  const control = element('button', label, className);
  control.type = 'button';
  // A swipe that began on a button must not also press it.
  control.onclick = (event) => { if (event.timeStamp > suppressClicks) action(event); };
  return control;
}

function toast(message, undoable = false) {
  $('toast').hidden = false;
  $('toast').firstChild.textContent = message;
  $('undo').hidden = !undoable;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, undoable ? 5000 : 2500);
}

const clock = (at) => new Date(at).toLocaleString([], Date.now() - at < 864e5
  ? { hour: 'numeric', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const answer = (event) => event.op === 'vote' ? event.answer : 'Undecided';

function sourceLabel(href) {
  try {
    const url = new URL(href);
    if (url.hostname.endsWith('chatgpt.com')) return 'ChatGPT conversation';
    const text = url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/$/, '');
    return text.length > 42 ? text.slice(0, 40) + '…' : text;
  } catch {
    return href;
  }
}

// One node per decision, built once and updated in place: a sync never replaces what you are tapping.
function decision(card, compact = false) {
  const node = element('article', undefined, compact ? 'entry' : 'card');
  node.dataset.key = cardKey(card);
  node.dataset.rev = card.rev;
  const meta = element('div', undefined, 'meta');
  const where = element('span');
  const flag = button('', () => act(card, node.entry?.flagged ? 'unflag' : 'flag'), 'flag');
  meta.append(element('span', card.category ?? '', 'category'), where, flag);
  node.append(meta, element('h2', card.question));
  if (!compact) {
    if (card.context) {
      const context = element('div', undefined, 'context');
      context.append(markdown(card.context));
      node.append(context);
    }
    for (const name of card.media ?? []) {
      const image = element('img');
      Object.assign(image, { src: mediaUrl(card, name), alt: name, loading: 'lazy' });
      node.append(image);
    }
    if (card.sources?.length) {
      const sources = element('p', undefined, 'sources');
      for (const source of card.sources) sources.append(reference(sourceLabel(source), source));
      node.append(sources);
    }
  }
  const choose = (option) => act(card, 'vote', { option });
  const options = { a: button(card.a, () => choose('a'), 'option'), equal: button('= Equal', () => choose('equal'), 'equal'),
    b: button(card.b, () => choose('b'), 'option') };
  const choices = element('div', undefined, 'choices');
  choices.append(options.a, options.equal, options.b);
  const below = element('div', undefined, 'below');
  const when = element('span', '', 'when');
  const clear = button('Undecide', () => act(card, 'undecide'), 'quiet');
  below.append(when, clear);
  const note = element('textarea');
  Object.assign(note, { rows: 1, maxLength: 12000, placeholder: 'Add a comment…' });
  note.setAttribute('aria-label', 'Comment');
  let pause;
  const save = () => {
    clearTimeout(pause);
    pause = undefined;
    if (note.value !== (node.entry?.comment ?? '')) act(card, 'comment', { comment: note.value });
  };
  note.oninput = () => {
    clearTimeout(pause);
    pause = setTimeout(save, 1500);
  };
  note.onblur = save;
  note.onkeydown = (event) => { if (event.key === 'Escape') note.blur(); };
  node.flush = save;
  node.append(choices, below, note);
  let reveal;
  if (!compact && card.reveal) {
    reveal = element('section', undefined, 'reveal');
    reveal.append(element('h3', 'After your choice'), markdown(card.reveal));
    node.append(reveal);
  }
  node.update = (entry, label = '') => {
    node.entry = entry;
    where.textContent = label;
    for (const [option, control] of Object.entries(options)) control.setAttribute('aria-pressed', String(entry?.option === option));
    flag.setAttribute('aria-pressed', String(!!entry?.flagged));
    flag.textContent = entry?.flagged ? '⚑ Flagged' : '⚐ Flag';
    clear.style.visibility = entry?.option ? 'visible' : 'hidden';
    const trail = entry?.choices.length > 1 ? entry.choices.map(answer).join(' → ') : '';
    when.textContent = [entry?.vote && `Decided ${clock(entry.vote.at)}`, trail && `Changes: ${trail}`].filter(Boolean).join(' · ');
    if (document.activeElement !== note && !pause) note.value = entry?.comment ?? '';
    if (reveal) reveal.hidden = !entry?.option;
  };
  if (!compact) attachSwipe(node);
  return node;
}

function attachSwipe(node) {
  let start, dragging = false;
  node.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' || !event.isPrimary || event.target.closest('a, textarea')) return;
    start = { x: event.clientX, y: event.clientY, t: event.timeStamp, id: event.pointerId };
  });
  node.addEventListener('pointermove', (event) => {
    if (!start || event.pointerId !== start.id) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (!dragging) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) start = undefined;
      if (!start || Math.abs(dx) < 10) return;
      dragging = true;
      // Capture only once it is clearly a drag, so plain taps still reach the buttons.
      node.setPointerCapture(event.pointerId);
    }
    const possible = position[dx > 0 ? 'next' : 'previous'];
    node.style.translate = `${possible ? dx : dx / 4}px`;
    node.style.opacity = String(1 - Math.min(Math.abs(dx) / node.offsetWidth, 0.5));
  });
  const end = (event) => {
    const began = start;
    start = undefined;
    if (!began || !dragging) return;
    dragging = false;
    suppressClicks = event.timeStamp + 300;
    const dx = event.clientX - began.x;
    const speed = Math.abs(dx) / Math.max(event.timeStamp - began.t, 1);
    const direction = dx > 0 ? 'next' : 'previous';
    const far = Math.abs(dx) > Math.min(110, node.offsetWidth * 0.25) || (Math.abs(dx) > 40 && speed > 0.45);
    if (event.type === 'pointerup' && far && position[direction]) return move(direction);
    const from = node.style.translate;
    node.style.translate = node.style.opacity = '';
    if (motion()) node.animate([{ translate: from }, { translate: '0px' }], { duration: 180, easing: 'ease-out' });
    if (far && event.type === 'pointerup') toast(direction === 'next' ? 'This is the last one here' : 'This is the first one here');
  };
  node.addEventListener('pointerup', end);
  node.addEventListener('pointercancel', end);
}

const flushComments = () => content.querySelectorAll('article').forEach((node) => node.flush?.());

function move(direction) {
  if (preferences().page !== 'queue') return;
  const card = direction === 'pending' ? pendingCard : position[direction];
  if (!card) return toast(direction === 'pending' ? 'No pending decisions' : 'No more cards this way');
  flushComments();
  currentKey = cardKey(card);
  render();
  if (content.getBoundingClientRect().top < 0) window.scrollTo({ top: content.offsetTop - 8 });
  const node = content.querySelector('.card');
  // Swiping right reveals the next card from the left, like turning it aside.
  if (node && motion()) node.animate([{ translate: `${direction === 'previous' ? 48 : -48}px`, opacity: 0 },
    { translate: '0px', opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

function renderCard(filter) {
  const card = position.active;
  let node = content.querySelector('.card');
  if (!card) {
    if (node) flushComments();
    const text = !state.etag && !state.cards.length ? 'Opening your deck…'
      : { pending: 'No pending decisions here.', recent: 'Nothing decided in the last hour.', flagged: 'No flagged decisions.' }[filter]
        ?? 'No decisions in this view.';
    if (content.textContent !== text) content.replaceChildren(element('p', text, 'empty'));
    return;
  }
  if (!node || node.dataset.key !== cardKey(card) || node.dataset.rev !== card.rev) {
    if (node) node.flush();
    node = decision(card);
    content.replaceChildren(node);
  }
  node.update(view.byCard.get(cardKey(card)), `${position.index + 1} of ${cards.length}`);
}

function renderHistory(category, filter, now) {
  const entries = [...view.byCard.values()].filter((entry) => (entry.choices.length || entry.comments.length || entry.flags.length)
    && (!category || entry.snapshot.category === category) && FILTERS[filter](entry, now))
    .sort((a, b) => b.touched - a.touched);
  const existing = new Map([...content.querySelectorAll('.entry')].map((node) => [node.dataset.key, node]));
  const nodes = entries.map((entry) => {
    const key = cardKey(entry.snapshot);
    const node = existing.get(key) ?? decision(entry.snapshot, true);
    const present = state.cards.find((card) => card.id === entry.snapshot.id);
    node.update(entry, present && cardKey(present) !== key ? 'Earlier version' : '');
    return node;
  });
  if (!entries.length) {
    content.replaceChildren(element('p', 'Your decisions, comments and flags will appear here.', 'empty'));
    return;
  }
  // Keep the order while you edit, so an entry doesn't jump away from your finger.
  const sameSet = nodes.length === existing.size && nodes.every((node) => existing.has(node.dataset.key));
  const typing = content.contains(document.activeElement) && document.activeElement.matches('textarea');
  if (!sameSet && !typing) content.replaceChildren(...nodes);
}

function syncStatus() {
  const waiting = state.pending.filter((event) => !event.acked).length;
  const ago = state.syncedAt && Math.round((Date.now() - state.syncedAt) / 60000);
  const label = waiting ? `${waiting} to sync${syncError ? ' · offline' : ''}`
    : syncError && !state.syncedAt ? 'Offline' : state.syncedAt ? `Synced ${ago < 1 ? 'now' : ago < 60 ? ago + 'm ago' : clock(state.syncedAt)}`
      : 'Connecting…';
  $('sync-status').textContent = label;
  $('sync-status').classList.toggle('waiting', !!waiting);
  $('sync-status').title = syncError ? `${syncError.message} · tap to retry` : 'Sync now';
  const warning = state.warning || (syncError?.server ? syncError.message : '');
  $('warning').hidden = !warning;
  $('warning').textContent = warning;
}

function render() {
  if (!state) return;
  const { page, category, filter } = preferences();
  const now = Date.now();
  view = project(state);
  const names = ['', ...new Set([...state.cards, ...[...view.byCard.values()].map((entry) => entry.snapshot)]
    .map((card) => card.category).filter(Boolean))].sort();
  const select = $('category');
  if (select.dataset.names !== names.join('\n')) {
    select.dataset.names = names.join('\n');
    select.replaceChildren(...names.map((name) => Object.assign(element('option', name || 'All categories'), { value: name })));
  }
  select.value = category;
  $('queue-tab').setAttribute('aria-pressed', String(page === 'queue'));
  $('history-tab').setAttribute('aria-pressed', String(page === 'history'));
  cards = state.cards.filter((card) => !category || card.category === category);
  for (const chip of document.querySelectorAll('[data-filter]')) {
    const test = FILTERS[chip.dataset.filter];
    chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    chip.lastChild.textContent = cards.filter((card) => test(view.byCard.get(cardKey(card)), now)).length;
  }
  if (!currentKey) {
    const saved = cards.find((card) => card.id === localStorage.getItem('swipe-card'));
    if (saved) currentKey = cardKey(saved);
  }
  position = browse(cards, (card) => FILTERS[filter](view.byCard.get(cardKey(card)), now), currentKey);
  if (page === 'queue' && position.active) {
    currentKey = cardKey(position.active);
    localStorage.setItem('swipe-card', position.active.id);
  }
  pendingCard = nextPending(cards, view.byCard, position.index);
  $('action-bar').hidden = page !== 'queue';
  $('previous').disabled = !position.previous;
  $('next').disabled = !position.next;
  $('next-pending').disabled = !pendingCard;
  syncStatus();
  if (page === 'history') renderHistory(category, filter, now);
  else renderCard(filter);
}

const withInflight = (value) => inflight.length
  ? { ...value, pending: [...value.pending, ...inflight.filter((event) => !value.pending.some((other) => other.id === event.id))] }
  : value;

// Reads and writes run in order, so an older read can never hide a newer choice.
function refresh() {
  saving = saving.then(async () => { state = withInflight(await db()); }).catch(() => {}).then(render);
  return saving;
}

const MESSAGES = { vote: 'Choice saved', comment: 'Comment saved', undo: 'Undone', undecide: 'Choice cleared',
  flag: 'Flagged to revisit', unflag: 'Flag removed' };

// Shown at once, written to IndexedDB in order, then synced. Nothing waits on the network.
function act(card, op, fields = {}) {
  const event = { ...fields, id: crypto.randomUUID(), device: state.device, seen: state.cursor, basis: state.head,
    op, snapshot: card, rev: card.rev, time: new Date().toISOString() };
  if (op === 'vote') event.answer = fields.option === 'equal' ? 'Equal' : card[fields.option];
  inflight.push(event);
  state = withInflight(state);
  render();
  toast(MESSAGES[op], op !== 'undo');
  globalThis.navigator.vibrate?.(10);
  saving = saving.then(async () => {
    try {
      state = await db((latest) => ({ ...latest,
        pending: [...latest.pending, { ...event, seen: latest.cursor, basis: latest.head }] }));
    } catch (error) {
      toast(`Couldn’t save: ${error.message}`);
      state = { ...state, pending: state.pending.filter((other) => other.id !== event.id) };
    } finally {
      inflight.splice(inflight.indexOf(event), 1);
      state = withInflight(state);
      render();
    }
    queueSync(400);
    void registration?.then((reg) => reg?.sync?.register('swipe-outbox')).catch(() => {});
  });
}

function undo() {
  if (view.undo) act(view.undo.snapshot, 'undo', { target: view.undo.id });
  else toast('Nothing to undo');
}

function queueSync(delay = 0) {
  clearTimeout(timer);
  timer = setTimeout(runSync, delay);
}

async function runSync() {
  if (syncing) return queueSync(1000);
  syncing = true;
  try {
    await sync();
    syncError = undefined;
    backoff = 3000;
    if ((await db()).pending.some((event) => !event.acked)) queueSync();
  } catch (error) {
    syncError = error;
    queueSync(backoff);
    backoff = Math.min(backoff * 2, 120000);
  } finally {
    syncing = false;
    await refresh();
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
  for (const chip of document.querySelectorAll('[data-filter]')) chip.onclick = () => navigate({ filter: chip.dataset.filter });
  $('previous').onclick = () => move('previous');
  $('next').onclick = () => move('next');
  $('next-pending').onclick = () => move('pending');
  $('undo').onclick = undo;
  $('sync-status').onclick = () => queueSync();
  content.addEventListener('focusout', () => setTimeout(render));
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => queueSync());
  window.addEventListener('pagehide', flushComments);
  document.addEventListener('visibilitychange', () => document.hidden ? flushComments() : queueSync());
  setInterval(() => { if (!document.hidden && !syncError) queueSync(); }, 30000);
  setInterval(render, 60000);
  if (typeof BroadcastChannel === 'function') new BroadcastChannel('swipe').onmessage = refresh;
  document.addEventListener('keydown', (event) => {
    if (event.repeat || event.ctrlKey || event.metaKey || event.altKey
        || event.target.closest('input, textarea, select, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key === 'u') return undo();
    const card = preferences().page === 'queue' && position.active;
    if (!card) return;
    const actions = {
      arrowleft: () => move('previous'), arrowright: () => move('next'), n: () => move('pending'),
      1: () => act(card, 'vote', { option: 'a' }), 2: () => act(card, 'vote', { option: 'b' }),
      '=': () => act(card, 'vote', { option: 'equal' }),
      f: () => act(card, view.byCard.get(cardKey(card))?.flagged ? 'unflag' : 'flag'),
      c: () => content.querySelector('.card textarea')?.focus(),
    };
    if (!actions[key]) return;
    event.preventDefault();
    actions[key]();
  });
  render();
  queueSync();
  void navigator.storage?.persist?.();
}

start().catch((error) => { content.textContent = `Couldn’t open local storage: ${error.message}`; });
