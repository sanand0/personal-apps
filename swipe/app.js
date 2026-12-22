import { FILTERS, accuracy, browse, cardKey, empty, nextPending, project, scored } from './model.js';
import { db, mediaUrl, sync } from './sync.js';
import { element, home, markdown, reference } from './markdown.js';
import { deviceName, initializeDevice, openDeviceNameDialog } from '/shared/device.js';

const $ = (id) => document.getElementById(id);
const content = $('content');
const motion = () => !matchMedia('(prefers-reduced-motion: reduce)').matches;
const inflight = [];
// anchorKey: the card you last acted on or opened, which stays in view even when the filter no longer matches it.
let state, view, position, cards = [], currentKey, anchorKey, pendingCard;
let saving = Promise.resolve(), syncing = false, syncError, timer, backoff = 3000, toastTimer, suppressClicks = 0;
const registration = navigator.serviceWorker?.register('/swipe/sw.js', { type: 'module' }).catch(() => null);
// The launcher is on the same host's default HTTPS port (the apps run on :8443).
if (location.protocol === 'https:') $('home-link').href = `https://${location.hostname}/`;

// One theme setting for Chats and Swipe (/shared/theme.js). The button cycles Auto → Paper → Sepia → Dark → Black.
const showTheme = (theme) => { $('theme').title = $('theme').ariaLabel = `Theme: ${window.theme.names[theme]} (change)`; };
const showDevice = () => {
  const name = deviceName();
  $('device-name-current').textContent = name || 'Not named';
  $('open-settings').title = $('open-settings').ariaLabel = name ? `Settings (device: ${name})` : 'Settings';
};
void initializeDevice().then(showDevice);
window.addEventListener('device-name-changed', showDevice);
showTheme(window.theme.get());
$('theme').onclick = () => {
  const theme = window.theme.next();
  showTheme(theme);
  toast(`Theme: ${window.theme.names[theme]}`);
};

function preferences() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const filter = hash.get('filter') ?? 'all';
  return { page: hash.get('view') === 'history' ? 'history' : 'queue', category: hash.get('category') ?? '',
    filter: filter in FILTERS ? filter : 'all' };
}

function navigate(changes) {
  if ('filter' in changes || 'category' in changes) anchorKey = undefined;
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
const answer = (event) => ({ vote: event.answer, skip: 'Skipped' })[event.op] ?? 'Undecided';
const toggleSkip = (card, entry) => act(card, entry?.skipped ? 'undecide' : 'skip');
// The prediction isn't in the revision, so a revised guess must still rebuild the card that votes with it.
const version = (card) => card.rev + JSON.stringify(card.prediction ?? '');
const percent = (value) => `${Math.round(value * 100)}%`;

// After your first vote: what the AI guessed, how sure it was, whether it matched, and why.
function predictionReveal(card) {
  const section = element('section', undefined, 'reveal prediction');
  const verdict = element('p', '', 'verdict');
  const reason = element('p', '', 'why');
  section.append(element('h3', 'AI predicted'), verdict, reason);
  section.hidden = true;
  section.show = (score) => {
    section.hidden = !score;
    if (!score) return;
    section.dataset.hit = score.hit;
    verdict.replaceChildren(element('strong', score.option === 'equal' ? 'Equal' : card[score.option]),
      ` · ${percent(score.confidence)} sure · ${score.hit ? '✓ Matched your first choice' : '✗ Your first choice differed'}`);
    reason.textContent = score.reason;
  };
  return section;
}

function sourceLabel(href) {
  try {
    const url = new URL(href, home);
    // A home-directory file is named by its file name (and line anchor).
    if (url.hostname === location.hostname && url.pathname.startsWith('/~/'))
      return decodeURIComponent(url.pathname.split('/').pop()) + url.hash;
    if (url.hostname.endsWith('chatgpt.com')) return 'ChatGPT conversation';
    const text = url.hostname.replace(/^www\./, '') + url.pathname.replace(/\/$/, '');
    return text.length > 42 ? text.slice(0, 40) + '…' : text;
  } catch {
    return href;
  }
}

// One node per decision, built once and updated in place: a sync never replaces what you are tapping.
function decision(card) {
  const node = element('article', undefined, 'card');
  node.dataset.key = cardKey(card);
  node.dataset.rev = version(card);
  const meta = element('div', undefined, 'meta');
  const where = element('span');
  meta.append(element('span', card.category ?? '', 'category'), where);
  node.append(meta, element('h2', card.question));
  if (card.context) {
    const context = element('div', undefined, 'context');
    context.append(markdown(card.context, card.missing));
    node.append(context);
  }
  for (const name of card.media ?? []) {
    const image = element('img');
    Object.assign(image, { src: mediaUrl(card, name), alt: name, loading: 'lazy' });
    node.append(image);
  }
  if (card.sources?.length) {
    const sources = element('p', undefined, 'sources');
    for (const source of card.sources) sources.append(reference(sourceLabel(source), source, card.missing));
    node.append(sources);
  }
  const choose = (option) => act(card, 'vote', { option });
  const options = { a: button(card.a, () => choose('a'), 'option'), equal: button('= Equal', () => choose('equal'), 'equal'),
    b: button(card.b, () => choose('b'), 'option') };
  const choices = element('div', undefined, 'choices');
  choices.append(options.a, options.equal, options.b);
  const below = element('div', undefined, 'below');
  const when = element('span', '', 'when');
  // Skip sits with the choices it sets aside, under them, so the header keeps to one line.
  const skip = button('⤼ Skip', () => act(card, 'skip'), 'skip');
  const clear = button('Undecide', () => act(card, 'undecide'), 'quiet');
  below.append(when, clear, skip);
  const note = element('textarea');
  Object.assign(note, { rows: 1, maxLength: 12000, placeholder: 'Add a comment…' });
  note.setAttribute('aria-label', 'Comment');
  // Saving a comment is confirmed inside the box, not with a toast over the card.
  const saved = element('output', '', 'saved');
  const field = element('div', undefined, 'note');
  field.append(note, saved);
  node.saved = () => {
    saved.textContent = 'Saved';
    clearTimeout(saved.timer);
    saved.timer = setTimeout(() => { saved.textContent = ''; }, 2000);
  };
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
  node.append(choices, below, field);
  let reveal;
  if (card.reveal) {
    reveal = element('section', undefined, 'reveal');
    reveal.append(element('h3', 'After your choice'), markdown(card.reveal, card.missing));
    node.append(reveal);
  }
  const guess = predictionReveal(card);
  node.append(guess);
  node.update = (entry, label = '') => {
    node.entry = entry;
    where.textContent = label;
    for (const [option, control] of Object.entries(options)) control.setAttribute('aria-pressed', String(entry?.option === option));
    node.dataset.status = entry?.vote ? 'decided' : entry?.skipped ? 'skipped' : 'pending';
    clear.hidden = !entry?.resolved;
    skip.hidden = !!entry?.skipped;
    const trail = entry?.choices.length > 1 ? entry.choices.map(answer).join(' → ') : '';
    const resolved = entry?.resolved && `${entry.vote ? 'Decided' : 'Skipped'} ${clock(entry.resolved.at)}`;
    when.textContent = [resolved, trail && `Changes: ${trail}`].filter(Boolean).join(' · ');
    if (document.activeElement !== note && !pause) note.value = entry?.comment ?? '';
    if (reveal) reveal.hidden = !entry?.option;
    // Shown once you've voted, even if you later undecide: you've already seen it.
    const score = scored(entry);
    guess.show(score);
    // A miss is where your reason teaches the most.
    note.placeholder = score && !score.hit ? 'Why not the AI’s guess? Add a comment…' : 'Add a comment…';
  };
  attachSwipe(node);
  return node;
}

const threshold = (node) => Math.min(110, node.offsetWidth * 0.25);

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
    const shift = possible ? dx : dx / 4;
    node.style.translate = `${shift}px`;
    node.style.setProperty('--shift', `${shift}px`);
    node.style.opacity = String(1 - Math.min(Math.abs(dx) / node.offsetWidth, 0.5));
    // Name the destination while dragging, so the direction is never a guess.
    node.dataset.hint = !possible ? (dx > 0 ? 'Last card here' : 'First card here') : dx > 0 ? 'Next ›' : '‹ Previous';
    const armed = !!possible && Math.abs(dx) > threshold(node);
    node.classList.toggle('armed', armed);
    $('next').classList.toggle('armed', armed && dx > 0);
    $('previous').classList.toggle('armed', armed && dx < 0);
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
    const far = Math.abs(dx) > threshold(node) || (Math.abs(dx) > 40 && speed > 0.45);
    delete node.dataset.hint;
    for (const control of [node, $('next'), $('previous')]) control.classList.remove('armed');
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
  currentKey = anchorKey = cardKey(card); // shown even if the filter excludes it (Next pending under Last hour)
  render();
  if (content.getBoundingClientRect().top < 0) window.scrollTo({ top: content.offsetTop - 8 });
  const node = content.querySelector('.card');
  // Swiping right reveals the next card from the left, like turning it aside.
  if (node && motion()) node.animate([{ translate: `${direction === 'previous' ? 48 : -48}px`, opacity: 0 },
    { translate: '0px', opacity: 1 }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
}

function emptyText(filter, category) {
  if (!state.etag && !state.cards.length) return 'Opening your deck…';
  const where = category ? ` in ${category}` : '';
  return {
    pending: `Nothing pending${where}: every decision is made or skipped.`,
    recent: `Nothing decided or skipped${where} in the last hour.`,
  }[filter] ?? `No decisions${where} in the deck yet.`;
}

function renderCard(filter, category) {
  const card = position.active;
  let node = content.querySelector('.card');
  if (!card) {
    if (node) flushComments();
    const text = emptyText(filter, category);
    if (content.firstChild?.textContent === text) return;
    const empty = element('div', undefined, 'empty');
    empty.append(element('p', text));
    if (filter !== 'all' && state.cards.length) empty.append(button('Show all decisions', () => navigate({ filter: 'all' })));
    content.replaceChildren(empty);
    return;
  }
  if (!node || node.dataset.key !== cardKey(card) || node.dataset.rev !== version(card)) {
    if (node) node.flush();
    node = decision(card);
    content.replaceChildren(node);
  }
  node.update(view.byCard.get(cardKey(card)), `${position.index + 1} of ${cards.length}`);
}

// History is for scanning: one row per decision with your answer. Tap a row to open its card and change it.
function historyRow(entry) {
  const key = cardKey(entry.snapshot);
  const current = cards.some((card) => cardKey(card) === key);
  const row = element(current ? 'button' : 'div', undefined, 'row');
  row.dataset.key = key;
  row.dataset.status = entry.vote ? 'decided' : entry.skipped ? 'skipped' : 'pending';
  if (current) {
    row.type = 'button';
    row.onclick = () => {
      currentKey = anchorKey = key;
      navigate({ page: 'queue' });
      window.scrollTo({ top: 0 });
    };
  }
  const trail = entry.choices.length > 1 ? entry.choices.map(answer).join(' → ') : '';
  const replaced = !current && (state.cards.some((card) => card.id === entry.snapshot.id) ? 'Earlier version' : 'No longer in the deck');
  const score = scored(entry);
  const guess = score && `AI guess ${score.hit ? '✓' : '✗'} ${percent(score.confidence)}`;
  // Category leads the question; question, answer and comment show in full.
  const question = element('span', undefined, 'question');
  if (entry.snapshot.category) question.append(element('span', entry.snapshot.category, 'category'), ' ');
  question.append(entry.snapshot.question);
  row.append(question, element('span', entry.vote?.answer ?? (entry.skipped ? 'Skipped' : 'Undecided'), 'answer'),
    element('span', [clock(entry.touched), trail, replaced, guess].filter(Boolean).join(' · '), 'when'));
  if (entry.comment) row.append(element('span', entry.comment, 'comment'));
  const item = element('li');
  item.append(row);
  return item;
}

function renderHistory(category, filter, now) {
  const entries = [...view.byCard.values()].filter((entry) => (entry.choices.length || entry.comments.length)
    && (!category || entry.snapshot.category === category) && FILTERS[filter](entry, now))
    .sort((a, b) => b.touched - a.touched);
  if (!entries.length) {
    content.replaceChildren(element('p', filter === 'all' ? 'Your decisions and comments will appear here.' : emptyText(filter, category), 'empty'));
    return;
  }
  const focused = document.activeElement?.closest?.('.history .row')?.dataset.key;
  const list = element('ol', undefined, 'history');
  list.append(...entries.map(historyRow));
  // Calibration at a glance, for whatever the filter and category show.
  const { count, hits, expected } = accuracy(entries);
  content.replaceChildren(...(count ? [element('p', `The AI guessed your first choice on ${hits} of ${count} cards `
    + `(${percent(hits / count)}). Its confidence implied ${Math.round(expected * 10) / 10}.`, 'accuracy')] : []), list);
  if (focused) content.querySelector(`.history .row[data-key="${CSS.escape(focused)}"]`)?.focus();
}

function syncStatus() {
  const waiting = state.pending.filter((event) => !event.acked).length;
  const ago = state.syncedAt && Math.round((Date.now() - state.syncedAt) / 60000);
  const label = waiting ? `${waiting} to sync${syncError ? ' · offline' : ''}`
    : syncError && !state.syncedAt ? 'Offline' : state.syncedAt ? `Synced ${ago < 1 ? 'now' : ago < 60 ? ago + 'm ago' : clock(state.syncedAt)}`
      : 'Connecting…';
  // A dot, with the count while actions wait; the words are in its tooltip and label.
  $('sync-status').textContent = waiting || '';
  $('sync-status').classList.toggle('waiting', !!waiting);
  $('sync-status').classList.toggle('offline', !!syncError || !state.syncedAt);
  $('sync-status').ariaLabel = label;
  $('sync-status').title = `${label} · ${syncError ? `${syncError.message} · tap to retry` : 'tap to sync now'}`;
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
  position = browse(cards, (card) => FILTERS[filter](view.byCard.get(cardKey(card)), now), currentKey, currentKey === anchorKey);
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
  else renderCard(filter, category);
}

const withInflight = (value) => inflight.length
  ? { ...value, pending: [...value.pending, ...inflight.filter((event) => !value.pending.some((other) => other.id === event.id))] }
  : value;

// Reads and writes run in order, so an older read can never hide a newer choice.
function refresh() {
  saving = saving.then(async () => { state = withInflight(await db()); }).catch(() => {}).then(render);
  return saving;
}

const MESSAGES = { vote: 'Choice saved', skip: 'Skipped', undo: 'Undone', undecide: 'Back to pending' };

// Shown at once, written to IndexedDB in order, then synced. Nothing waits on the network.
function act(card, op, fields = {}) {
  const event = { ...fields, id: crypto.randomUUID(), device: state.device, seen: state.cursor, basis: state.head,
    op, snapshot: card, rev: card.rev, time: new Date().toISOString() };
  if (op === 'vote') event.answer = fields.option === 'equal' ? 'Equal' : card[fields.option];
  inflight.push(event);
  anchorKey = cardKey(card);
  state = withInflight(state);
  render();
  if (op === 'comment') content.querySelector(`[data-key="${CSS.escape(cardKey(card))}"]`)?.saved?.();
  else toast(MESSAGES[op], op !== 'undo');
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
  $('open-settings').onclick = () => $('settings-dialog').showModal();
  $('rename-device').onclick = () => void openDeviceNameDialog();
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
        || event.target.closest('input, textarea, select, [contenteditable]') || $('help').open) return;
    const key = event.key.toLowerCase();
    if (key === 'u') return undo();
    if (event.key === '?') return $('help').showModal();
    const card = preferences().page === 'queue' && position.active;
    if (!card) return;
    const actions = {
      arrowleft: () => move('previous'), arrowright: () => move('next'), n: () => move('pending'),
      1: () => act(card, 'vote', { option: 'a' }), 2: () => act(card, 'vote', { option: 'b' }),
      '=': () => act(card, 'vote', { option: 'equal' }),
      s: () => toggleSkip(card, view.byCard.get(cardKey(card))),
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
