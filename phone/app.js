// @ts-check
import { DAY, appLogo, appName, arrange, batteryHours, dayStart, fileOrder, fileRow, hue, initials, matches, syncChecks, timeline, tree, usageDays, usual } from './model.js';

const $ = (id) => document.getElementById(id);
const VIEWS = ['now', 'messages', 'calls', 'files', 'time', 'sync'];
const TITLES = { now: 'Phone', messages: 'SMS', calls: 'Calls', files: 'Files', time: 'Time', sync: 'Sync' };
const HINTS = { now: 'Search a name, number, shop or file', messages: 'Search SMS', calls: 'Search a name or number', files: 'Search files, folders, WhatsApp chats' };
const DEFAULTS = { q: '', kind: 'all', by: 'time', sort: 'new', up: '', look: 'tree', open: '', days: '7', day: '' };
/** What the server has sent so far. A missing key is still loading. */
const data = {};
const failed = {};
let live = {};
let busy = false;
let state = read();
let shown = 100;
/** Long texts and big folders the reader has opened. Kept so that a refresh doesn't close them. */
const expanded = new Set();
const folderLimit = new Map();

// ---------------------------------------------------------------- small helpers

/** An element. Strings become text nodes, so nothing from the phone is ever parsed as HTML. */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else if (key.startsWith('--')) element.style.setProperty(key, value);
    else element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat(3).filter((child) => child != null && child !== false && child !== ''));
  return element;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#${name}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
const format = (options) => { const f = new Intl.DateTimeFormat('en-GB', options); return (t) => f.format(t); };
const clock = format({ hour: '2-digit', minute: '2-digit' });
const dayName = format({ day: 'numeric', month: 'short' });
const dayYear = format({ day: 'numeric', month: 'short', year: 'numeric' });
const weekday = format({ weekday: 'long', day: 'numeric', month: 'short' });
const fullTime = format({ dateStyle: 'full', timeStyle: 'medium' });
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const capital = (text) => text[0].toUpperCase() + text.slice(1);

function dayTitle(t) {
  const today = dayStart(Date.now());
  return t >= today ? 'Today' : t >= today - DAY ? 'Yesterday' : t > today - 300 * DAY ? weekday(t) : dayYear(t);
}
function when(t, short = false) {
  const today = dayStart(Date.now());
  const text = short || t >= today ? clock(t) : t >= today - DAY ? `Yesterday ${clock(t)}` : t > today - 300 * DAY ? `${dayName(t)} ${clock(t)}` : dayYear(t);
  return h('time', { class: 'meta', datetime: new Date(t).toISOString(), title: fullTime(t) }, text);
}
function ago(t) {
  const minutes = Math.max(0, Math.round((Date.now() - t) / 60e3));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 48 * 60) return `${plural(Math.round(minutes / 60), 'hour')} ago`;
  return `${plural(Math.round(minutes / 1440), 'day')} ago`;
}
const bytes = (n) => n < 1e3 ? `${n} B` : n < 1e6 ? `${Math.round(n / 1e3)} KB` : n < 1e9 ? `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB` : `${(n / 1e9).toFixed(1)} GB`;
const span = (secs) => { const m = Math.round(secs / 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };

/** Text with the searched words marked. */
function marked(text) {
  const words = state.q.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return [text];
  return text.split(new RegExp(`(${words.join('|')})`, 'gi')).map((part, i) => i % 2 ? h('mark', {}, part) : part);
}
function copyButton(text, label, name) {
  return h('button', { type: 'button', class: name, title: 'Copy', 'data-key': `copy-${text}`, onclick: async ({ currentTarget: button }) => {
    const before = [...button.childNodes];
    try { await navigator.clipboard.writeText(text); button.replaceChildren('Copied'); } catch { button.replaceChildren('Couldn’t copy'); }
    setTimeout(() => button.replaceChildren(...before), 1500);
  } }, label, icon('copy'));
}

// ---------------------------------------------------------------- state in the URL: #/files?kind=photos&sort=size

function read() {
  const [path, query] = location.hash.replace(/^#\/?/, '').split('?');
  const params = new URLSearchParams(query);
  return { view: VIEWS.includes(path) ? path : 'now', ...Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, params.get(key) ?? value])) };
}
function change(patch) {
  state = { ...state, ...patch };
  const params = new URLSearchParams(Object.entries(DEFAULTS).filter(([key, value]) => state[key] !== value).map(([key]) => [key, state[key]]));
  history.replaceState(null, '', `#/${state.view}${params.size ? `?${params}` : ''}`);
  if (!('open' in patch)) shown = 100;
  render();
}

// ---------------------------------------------------------------- controls

const chips = (options) => h('div', { class: 'chips', role: 'group', 'aria-label': 'Show' }, Object.entries(options).map(([kind, [name, glyph]]) =>
  h('button', { type: 'button', 'data-key': `kind-${kind}`, 'aria-pressed': String(state.kind === kind), onclick: () => change({ kind }) }, glyph && icon(glyph), name)));
/** Side-by-side choices, one of which is on. */
const segmented = (key, label, options) => h('div', { class: 'segmented', role: 'group', 'aria-label': label }, Object.entries(options).map(([value, [name, glyph]]) =>
  h('button', { type: 'button', 'data-key': `${key}-${value}`, 'aria-pressed': String(state[key] === value), onclick: () => change({ [key]: value }) }, icon(glyph), name)));
const select = (value, options, onchange) => h('select', { 'data-key': 'sort', 'aria-label': 'Sort', onchange: ({ target }) => onchange(target.value) },
  Object.entries(options).map(([key, name]) => h('option', { value: key, selected: key === value }, name)));
const link = (href, text) => h('a', { href }, text);
const empty = (text) => h('p', { class: 'empty' }, text);
const more = (text, onclick) => h('button', { type: 'button', class: 'more', 'data-key': 'more', onclick }, text);
const waitingFor = (key) => empty(failed[key] ? `Couldn’t load this: ${failed[key]}` : 'Loading…');

// ---------------------------------------------------------------- faces: a person or app says who, the badge says what

const CALLS = { in: ['Answered', 'phone-incoming', 'green'], out: ['You called', 'phone-outgoing', 'blue'], missed: ['Missed call', 'phone-missed', 'red'],
  rejected: ['Declined', 'phone-off', 'grey'], blocked: ['Blocked', 'phone-off', 'grey'] };
const SMS = { code: ['One-time code', 'key-round', 'amber'], money: ['Money', 'wallet', 'teal'], parcel: ['Parcel', 'package', 'brown'], text: ['SMS', 'message-square-text', 'blue'] };
const FILES = { photos: ['Photo', 'image', 'purple'], videos: ['Video', 'video', 'purple'], audio: ['Audio', 'mic', 'red'], documents: ['Document', 'file-text', 'grey'] };

const tile = (glyph, tone, colour) => h('span', { class: `tile ${tone ?? ''}`, '--tile': colour }, icon(glyph));
function appTile(id) {
  const logo = appLogo(id);
  return logo ? tile(logo[0], '', logo[1]) : h('span', { class: 'tile letter', '--hue': hue(id) }, appName(id)[0]);
}
const avatar = (name) => h('span', { class: 'tile round letter', '--hue': hue(name) }, initials(name) || icon('contact'));
const withBadge = (face, badge) => { badge.classList.add('badge'); return h('span', { class: 'face' }, face, badge); };

function face(i) {
  if (i.type === 'people') return withBadge(avatar(i.who), appTile(i.app));
  if (i.type === 'calls') { const [, glyph, tone] = CALLS[i.kind] ?? CALLS.missed; return i.named && !i.spam ? withBadge(avatar(i.who), tile(glyph, tone)) : h('span', { class: 'face' }, tile(glyph, i.spam ? 'grey' : tone)); }
  if (i.type === 'sms') { const [, glyph, tone] = SMS[i.kind]; return i.person ? withBadge(avatar(i.who), tile(glyph, tone)) : h('span', { class: 'face' }, tile(glyph, tone)); }
  if (i.type === 'files') { const [, glyph, tone] = FILES[i.kind]; return h('span', { class: 'face' }, tile(glyph, tone)); }
  return h('span', { class: 'face' }, appTile(i.app));
}
/** What the badge means, in words: the meaning never rests on an icon or colour alone. */
function what(i) {
  if (i.type === 'calls') return [CALLS[i.kind]?.[0] ?? i.kind, i.times > 1 && `${i.times} times`, i.spam && 'marked as spam', i.secs > 0 && (i.kind === 'missed' ? `rang ${i.secs} s` : i.secs < 60 ? `${i.secs} s` : span(i.secs))].filter(Boolean).join(' · ');
  if (i.type === 'sms') return i.person && i.number !== i.who ? i.number : i.kind === 'text' ? 'SMS' : `SMS · ${SMS[i.kind][0]}`;
  if (i.type === 'files') return plural(i.files.length, FILES[i.kind][0].toLowerCase());
  return [i.who !== appName(i.app) && appName(i.app), i.times > 1 && `${i.times} times`].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------- files: thumbnails and names

const fileUrl = (path) => `api/file?path=${encodeURIComponent(path)}`;
const viewable = (f) => f.kind !== 'documents' && !/\.(hei[cf]|dng|mkv|3gp|amr)$/i.test(f.name);
/** Opens in the viewer, or downloads what a browser can't show. Ctrl-click still opens a new tab. */
const fileLink = (f, list, props, ...children) => viewable(f) ? h('a', { href: fileUrl(f.path), ...props, onclick: (event) => {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  openViewer(list.filter(viewable), f);
} }, children) : h('a', { href: `${fileUrl(f.path)}&download=1`, download: f.name, ...props }, children);
function picture(f) {
  const [, glyph, tone] = FILES[f.kind];
  if (f.kind !== 'photos' && f.kind !== 'videos') return tile(glyph, tone);
  // `loading` must come before `src`: the other way round, every picture in the list is fetched from the phone at once.
  const box = h('span', { class: 'thumb' }, h('img', { loading: 'lazy', decoding: 'async', src: `api/thumb?path=${encodeURIComponent(f.path)}&t=${f.t}`, alt: '',
    onerror: () => box.replaceWith(tile(glyph, tone)) }), f.kind === 'videos' && h('span', { class: 'play' }, '▶'));
  return box;
}

// ---------------------------------------------------------------- the feed: every kind of item, in one row design

/** Long text shows two lines; a click (or Enter) opens it, unless you are selecting. */
function said(i) {
  if (!i.text) return;
  const long = i.text.length > 90 || i.text.includes('\n');
  if (!long) return h('p', { class: 'said' }, marked(i.text));
  const open = expanded.has(i.id) || !!state.q;
  const toggle = (event) => {
    if (event.type === 'keydown' && event.key !== 'Enter') return;
    if (String(getSelection())) return;
    const closed = event.currentTarget.classList.toggle('clamp');
    event.currentTarget.ariaExpanded = String(!closed);
    closed ? expanded.delete(i.id) : expanded.add(i.id);
  };
  return h('p', { class: `said ${open ? '' : 'clamp'}`, tabindex: 0, role: 'button', 'data-key': i.id, 'aria-expanded': String(open), onclick: toggle, onkeydown: toggle }, marked(i.text));
}
const strip = (files) => h('div', { class: 'strip' }, files.slice(0, 8).map((f) => fileLink(f, files, { title: f.name, 'aria-label': f.name }, picture(f))),
  files.length > 8 && link(`#/files?look=grid`, `+${(files.length - 8).toLocaleString()}`));
function row(i, short) {
  const visual = i.type === 'files' && i.files.some((f) => f.kind === 'photos' || f.kind === 'videos');
  return h('li', { class: `row ${i.waiting ? 'waiting' : ''} ${i.spam ? 'faded' : ''}` }, face(i),
    h('div', { class: 'body' }, h('p', { class: 'who' }, i.out && 'To ', marked(i.who)), h('p', { class: 'meta' }, what(i)),
      i.type === 'files' ? visual ? strip(i.files) : i.files.slice(0, 4).map((f) => fileLink(f, i.files, { class: 'file' }, marked(f.name), h('small', {}, ` ${bytes(f.size)}`))) : said(i)),
    h('div', { class: `side ${i.type}` }, when(i.t, short),
      i.money && h('span', { class: `money ${i.money.way}`, title: { in: 'Money in', out: 'Money out' }[i.money.way] }, i.money.way && icon(i.money.way === 'out' ? 'arrow-up-right' : 'arrow-down-left'), i.money.text),
      i.code && copyButton(i.code, i.code, 'code-copy'),
      i.type === 'calls' && i.number && h('a', { class: 'quiet', href: `tel:${i.number}`, title: `Call ${i.who}`, 'aria-label': `Call ${i.who}` }, icon('phone'))));
}
const feed = (groups, byTime) => groups.map((g) => h('section', { class: 'group' }, h('h2', {}, g.title, h('span', { class: 'count' }, g.items.length.toLocaleString())), h('ul', { class: 'rows' }, g.items.map((i) => row(i, byTime)))));

let made = { key: [], items: [] };
/** The whole timeline, rebuilt only when something new has loaded: typing a search shouldn't redo it. */
function everything() {
  const key = [live, data.messages, data.files];
  if (!key.every((part, i) => part === made.key[i])) made = { key, items: timeline({ notifications: live.notifications, calls: data.messages?.calls, sms: data.messages?.sms, files: data.files ?? live.files?.map(fileRow) }, Date.now()) };
  return made.items;
}
const searched = (items) => state.q ? items.filter((i) => matches(state.q, i.who, i.text ?? '', i.number ?? '', i.app ? appName(i.app) : '', ...(i.files ?? []).flatMap((f) => [f.name, f.folder]))) : items;

// ---------------------------------------------------------------- views

/** Phone state as quick-settings tiles: the fill is the level. */
function status() {
  const { battery, wifi, volume, location: place, drain } = live;
  const hours = batteryHours(drain);
  const online = wifi?.supplicant_state === 'COMPLETED';
  const [ring, ringMax] = volume?.ring ?? [];
  const charging = battery?.status === 'CHARGING' || battery?.status === 'FULL';
  const quick = (glyph, value, note, level, low, href) => h(href ? 'a' : 'div', { class: `quick ${low ? 'low' : ''}`, '--level': level ?? 0, href, target: href && '_blank', rel: href && 'noreferrer' }, icon(glyph), h('span', {}, h('b', {}, value), h('small', {}, note)));
  return h('div', { class: 'quicks' },
    battery && quick(charging ? 'battery-charging' : 'battery', `${battery.percentage}%`, charging ? 'Charging' : hours ? `About ${plural(Math.max(1, Math.round(hours)), 'hour')} left` : 'Battery', battery.percentage / 100, battery.percentage <= 20 && !charging),
    ring != null && quick(ring ? 'volume-2' : 'volume-x', ring ? `${ring} of ${ringMax}` : 'Silent', ring && ring <= ringMax / 3 ? 'Ringer, quiet' : 'Ringer', ring / ringMax, !ring),
    wifi && quick(online ? 'wifi' : 'signal', online ? wifi.ssid : 'Mobile data', online ? 'Wi-Fi' : 'Not on Wi-Fi'),
    place && quick('map-pin', 'Open map', `Seen ${ago(place.t)}`, 0, false, `https://www.google.com/maps/search/?api=1&query=${place.lat},${place.lon}`));
}
/** Everyone waiting, once each: tap a face to see everything with them. */
function faces(items) {
  const people = new Map();
  for (const i of items) if (i.waiting && (i.type === 'people' || i.type === 'calls' || i.person)) { const name = i.who.split(/[:(] ?/)[0].trim() || i.who; if (!people.has(name)) people.set(name, i); }
  const count = (test) => items.filter((i) => i.waiting && test(i)).length;
  const written = count((i) => i.type === 'people' || (i.type === 'sms' && i.person)), missed = count((i) => i.type === 'calls');
  const parts = [written && plural(written, 'message'), missed && plural(missed, 'missed call')].filter(Boolean);
  return [h('p', { class: 'lede' }, parts.length ? `${parts.join(' and ')} waiting` : 'Nobody is waiting on you'),
    people.size > 0 && h('div', { class: 'faces' }, [...people].map(([name, i]) => h('button', { type: 'button', 'data-key': `face-${name}`, title: `${name}: ${what(i)}`, onclick: () => change({ q: name }) }, face(i), h('span', {}, name))))];
}
const KINDS = { people: (i) => i.type === 'people' || (i.type === 'sms' && i.person), calls: (i) => i.type === 'calls', sms: (i) => i.type === 'sms', files: (i) => i.type === 'files', apps: (i) => i.type === 'apps' || i.type === 'system' };

function now() {
  if (!live.at && !data.messages) return empty(live.error ? `${live.error}.` : 'Checking the phone. This takes about 10 seconds.');
  const all = everything();
  const since = Date.now() - Number(state.days) * DAY;
  let items = searched(state.q ? all : all.filter((i) => i.t > since));
  // System notices are noise in date order. They have their own group, and show under Apps.
  items = items.filter(KINDS[state.kind] ?? ((i) => i.type !== 'system' || state.by === 'type' || state.q));
  const cut = items.slice(0, state.q ? shown : undefined);
  const next = { 7: 30, 30: 90, 90: 365, 365: 3650 }[state.days];
  return [!state.q && [live.at && status(), faces(all.filter((i) => i.t > Date.now() - 60 * DAY))],
    chips({ all: ['All', 'history'], people: ['People', 'users'], calls: ['Calls', 'phone'], sms: ['SMS', 'message-square-text'], files: ['Files', 'image'], apps: ['Apps', 'layout-grid'] }),
    h('div', { class: 'controls' }, segmented('by', 'Arrange by', { time: ['Time', 'clock'], type: ['Type', 'layout-grid'], person: ['Sender', 'users'] }),
      select(state.sort, { new: 'Newest first', old: 'Oldest first', ...(state.by !== 'time' && { name: 'A to Z' }) }, (sort) => change({ sort }))),
    items.length ? feed(arrange(cut, state.by, state.sort, dayTitle), state.by === 'time') : empty(!data.messages || (state.q && !data.files) ? 'Loading…' : state.q ? `Nothing matches “${state.q}”. WhatsApp chats aren’t searched here, only their files and current notifications.` : `Nothing in the last ${state.days} days.`),
    state.q ? items.length > cut.length && more(`Show more (${(items.length - cut.length).toLocaleString()} left)`, () => { shown += 200; render(); })
      : next && more(next === 3650 ? 'Show everything' : `Show the last ${next === 365 ? 'year' : `${next} days`}`, () => change({ days: String(next) }))];
}

function pagedFeed(items, none) {
  return !items.length ? empty(none) : [feed(arrange(items.slice(0, shown), 'time', state.sort, dayTitle), true),
    items.length > shown && more(`Show more (${(items.length - shown).toLocaleString()} left)`, () => { shown += 200; render(); })];
}
/** Without the phone's own list, the archive just stops: say where. */
const stale = (what, newest) => newest && h('p', { class: 'note' }, `The latest ${what} here is from ${dayName(newest)}. `, link('#/sync', 'How to get newer ones'));
function messages() {
  if (!data.messages) return waitingFor('messages');
  const items = searched(everything().filter((i) => i.type === 'sms')).filter((i) => state.kind === 'all' || (state.kind === 'people' ? i.person : i.kind === state.kind));
  return [chips({ all: ['All', 'message-square-text'], people: ['People', 'users'], code: ['Codes', 'key-round'], money: ['Money', 'wallet'], parcel: ['Parcels', 'package'] }),
    !data.messages.smsLive && stale('SMS', data.messages.sms[0]?.t), pagedFeed(items, 'No SMS match.')];
}
function calls() {
  if (!data.messages) return waitingFor('messages');
  const kinds = { missed: (i) => i.kind === 'missed' && !i.spam, waiting: (i) => i.waiting, spoke: (i) => i.kind === 'in' || i.kind === 'out', spam: (i) => i.spam };
  const items = searched(everything().filter((i) => i.type === 'calls')).filter(kinds[state.kind] ?? (() => true));
  return [chips({ all: ['All', 'phone'], waiting: ['Not called back', 'bell'], missed: ['Missed', 'phone-missed'], spoke: ['Spoke', 'phone-incoming'], spam: ['Spam', 'phone-off'] }),
    !data.messages.callsLive && stale('call', data.messages.calls[0]?.t), pagedFeed(items, 'No calls match.')];
}

const ROOTS = { DCIM: 'camera', Download: 'download', Recordings: 'mic', Pictures: 'image', Documents: 'file-text', Movies: 'video', WhatsApp: 'b-whatsapp' };
const closed = new Set(); // folders closed while searching, when all matches start open
function files() {
  if (!data.files) return waitingFor('files');
  const list = data.files.filter((f) => (state.kind === 'all' || f.kind === state.kind) && (!state.q || matches(state.q, f.name, f.folder, f.whatsapp ? 'WhatsApp' : '', f.note)));
  const sort = state.sort === 'new' ? 'date' : state.sort;
  const down = sort === 'name' ? state.up === 'down' : state.up !== 'up'; // each sort starts the way it is usually wanted
  const order = fileOrder(sort, down);
  const { storage } = live;
  const page = () => { shown += 200; render(); };
  const rest = (n) => n > shown && more(`Show more (${(n - shown).toLocaleString()} left)`, page);
  const looks = {
    tree: () => { const root = tree(list, order); return h('div', { class: 'tree', onkeydown: walk }, branch(root, root.size, list.length <= 300)); },
    list: () => { list.sort(order); return [h('ul', { class: 'tree' }, list.slice(0, shown).map((f) => leaf(f, list, true))), rest(list.length)]; },
    grid: () => { const media = list.filter((f) => state.kind !== 'all' || f.kind === 'photos' || f.kind === 'videos').sort(order); return [h('ul', { class: 'grid' }, media.slice(0, shown).map((f) => h('li', {}, fileLink(f, media, { title: `${f.name}\n${bytes(f.size)}, ${fullTime(f.t)}${f.note ? `\n${f.note}` : ''}` }, picture(f), h('span', {}, marked(f.note.split(' · ')[0] || f.name)), h('small', {}, `${dayName(f.t)} · ${bytes(f.size)}`))))), rest(media.length)]; },
  };
  return [chips({ all: ['All', 'folder'], photos: ['Photos', 'image'], videos: ['Videos', 'video'], audio: ['Audio', 'mic'], documents: ['Documents', 'file-text'] }),
    h('div', { class: 'controls' }, segmented('look', 'Look', { tree: ['Folders', 'folder-tree'], list: ['List', 'list'], grid: ['Pictures', 'layout-grid'] }),
      h('span', { class: 'sorter' }, select(sort, { date: 'Date', name: 'Name', size: 'Size' }, (value) => change({ sort: value === 'date' ? 'new' : value, up: '' })),
        h('button', { type: 'button', class: 'square', 'data-key': 'direction', title: 'Reverse the order', 'aria-label': `${down ? 'Descending' : 'Ascending'}: reverse the order`, onclick: () => change({ up: down ? 'up' : 'down' }) }, icon(down ? 'arrow-down-wide-narrow' : 'arrow-up-narrow-wide')))),
    h('p', { class: 'note' }, `${plural(list.length, 'file')}, ${bytes(list.reduce((sum, f) => sum + f.size, 0))}.`, storage && ` The phone has ${bytes(storage.free)} free of ${bytes(storage.total)}.`),
    list.length ? (looks[state.look] ?? looks.tree)() : empty('No files match.')];
}
const openFolders = () => new Set(state.open.split('|').filter(Boolean));
const isOpen = (path, few) => state.q && few ? !closed.has(path) : openFolders().has(path);
function toggleFolder(path, few) {
  if (state.q && few) { closed.has(path) ? closed.delete(path) : closed.add(path); return render(); }
  const open = openFolders();
  open.has(path) ? open.delete(path) : open.add(path);
  change({ open: [...open].join('|') });
}
/** A folder's folders, then its files. `few`: a search narrow enough to show every match opened. */
function branch(node, largest, few) {
  const limit = folderLimit.get(node.path) ?? 40;
  return h('ul', {}, node.folders.map((d) => {
    const open = isOpen(d.path, few);
    const top = !node.path;
    return h('li', {}, h('button', { type: 'button', class: 'folder', 'aria-expanded': String(open), 'data-key': `folder-${d.path}`, onclick: () => toggleFolder(d.path, few) },
      icon('chevron-right'), tile(top && ROOTS[d.name] || (open ? 'folder-open' : 'folder'), top ? 'root' : 'plain', top && d.name === 'WhatsApp' ? '#1fa855' : null),
      h('span', { class: 'name' }, marked(d.name), h('small', {}, plural(d.count, 'file'))), h('span', { class: 'size' }, bytes(d.size), h('i', { '--share': d.size / largest })), h('span', { class: 'date' }, dayYear(d.t))),
      open && branch(d, largest, few));
  }), node.files.slice(0, limit).map((f) => leaf(f, node.files)),
  node.files.length > limit && h('li', {}, h('button', { type: 'button', class: 'folder-more', 'data-key': `more-${node.path}`, onclick: () => { folderLimit.set(node.path, limit + 100); render(); } }, `Show more (${(node.files.length - limit).toLocaleString()} left)`)));
}
const leaf = (f, list, where) => h('li', {}, fileLink(f, list, { class: 'leaf', 'data-key': `file-${f.path}`, title: viewable(f) ? 'Open' : 'Download' }, picture(f),
  h('span', { class: 'name' }, marked(f.name), (f.note || where) && h('small', {}, marked([where && f.folder, f.note].filter(Boolean).join(' · ')))), h('span', { class: 'size' }, bytes(f.size)), h('span', { class: 'date', title: fullTime(f.t) }, dayYear(f.t))));
/** Arrow keys move through the tree: right opens or goes in, left closes or goes up. */
function walk(event) {
  const rows = [...event.currentTarget.querySelectorAll('.folder, .leaf, .folder-more')];
  const at = rows.indexOf(document.activeElement);
  if (at < 0) return;
  const current = rows[at];
  const open = current.getAttribute('aria-expanded');
  const target = { ArrowDown: rows[at + 1], ArrowUp: rows[at - 1], Home: rows[0], End: rows.at(-1), ArrowRight: open === 'true' ? rows[at + 1] : null,
    ArrowLeft: open === 'true' ? null : current.closest('ul').previousElementSibling }[event.key];
  if ((event.key === 'ArrowRight' && open === 'false') || (event.key === 'ArrowLeft' && open === 'true')) { event.preventDefault(); return current.click(); }
  if (target) { event.preventDefault(); target.focus(); }
}

function time() {
  if (!data.usage) return waitingFor('usage');
  const { usage, days } = data.usage;
  if (!days.length) return empty('No app use has been synced yet.');
  const recent = days.slice(-14);
  const key = (d) => new Date(d.day - new Date(d.day).getTimezoneOffset() * 60e3).toISOString().slice(0, 10);
  const day = recent.find((d) => key(d) === state.day) ?? recent.at(-1);
  const most = Math.max(...recent.map((d) => d.secs), 1);
  const partial = day === days.at(-1);
  const typical = usual(days, day, usage);
  const gap = typical == null ? 0 : day.secs - typical;
  const top = (map) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const apps = top(day.apps), buzzes = top(day.buzzes);
  const bar = (id, share, value) => h('li', { class: 'app' }, appTile(id), h('span', { class: 'who' }, appName(id)), h('span', { class: 'meta' }, value), h('i', { class: 'share', '--share': share }));
  const slots = Array(48).fill(0);
  for (const [at, secs] of day.slots) slots[Math.floor(at / 1800e3)] += secs;
  return h('div', { class: 'time' },
    h('p', { class: 'lede' }, `${span(day.secs)} on ${weekday(day.day)}${partial ? ` by ${clock(usage.to)}` : ''}`,
      typical != null && (Math.abs(gap) < 600 ? ', about as usual' : `, ${span(Math.abs(gap))} ${gap > 0 ? 'more' : 'less'} than usual`)),
    h('div', { class: 'bars', role: 'group', 'aria-label': 'Screen time by day' }, recent.map((d) => h('button', {
      type: 'button', 'data-key': `day-${key(d)}`, 'aria-pressed': String(d === day), title: `${weekday(d.day)}: ${span(d.secs)}, ${plural(d.unlocks, 'unlock')}`, 'aria-label': `${weekday(d.day)}: ${span(d.secs)}`,
      '--share': d.secs / most, onclick: () => change({ day: key(d) }) }, h('span', {}, `${(d.secs / 3600).toFixed(1)} h`), h('i')))),
    h('div', { class: 'bar-days', 'aria-hidden': 'true' }, recent.map((d) => h(d === day ? 'b' : 'span', {}, new Date(d.day).getDate()))),
    h('h2', {}, 'Through the day'),
    h('div', { class: 'slots', role: 'img', 'aria-label': `Screen time by half hour, most at ${clock(day.day + slots.indexOf(Math.max(...slots)) * 1800e3)}` }, slots.map((secs, i) => h('span', { '--share': Math.min(1, secs / 1800), title: `${clock(day.day + i * 1800e3)}: ${span(secs)}` }, h('i')))),
    h('div', { class: 'slot-hours', 'aria-hidden': 'true' }, ['00:00', '06:00', '12:00', '18:00'].map((text) => h('span', {}, text))),
    h('p', { class: 'note' }, `${plural(day.unlocks, 'unlock')}. “Usual” is the middle of the 7 days before${partial ? ', up to the same time' : ''}. Synced to ${ago(usage.to)}.`),
    h('div', { class: 'columns' }, h('section', {}, h('h2', {}, 'On screen'), apps.length ? h('ul', {}, apps.map(([app, secs]) => bar(app, secs / apps[0][1], span(secs)))) : empty('Nothing recorded.')),
      h('section', {}, h('h2', {}, 'Interrupted you'), buzzes.length ? h('ul', {}, buzzes.map(([app, n]) => bar(app, n / buzzes[0][1], plural(n, 'time')))) : empty('Nothing recorded.'))));
}

const checks = () => syncChecks({ live, sync: data.sync, messages: data.messages }, Date.now());
const needsYou = (c) => c.state === 'late' || c.state === 'never';
const SOURCES = { shared_files: 'files', app_usage: 'app-use records', sms: 'SMS', calls: 'calls', contacts: 'contacts', events: 'calendar events', media: 'photo index entries', readera: 'ReadEra records', antennapod: 'podcast records' };
const CHECK_ICONS = { live: 'smartphone', files: 'folder-tree', usage: 'clock', records: 'contact', readera: 'book-open', antennapod: 'podcast', 'sms-live': 'message-square-text' };
function sync() {
  if (!data.sync) return waitingFor('sync');
  const list = checks().sort((a, b) => Number(needsYou(b)) - Number(needsYou(a)));
  const late = list.filter(needsYou).length;
  const { runs, arrived } = data.sync;
  const stop = (glyph, name, value, good) => h('div', { class: `stop ${good ? 'good' : 'bad'}` }, h('span', { class: 'tile round' }, icon(glyph)), h('b', {}, name), h('small', {}, value));
  const hop = (text) => h('div', { class: 'hop' }, h('small', {}, text));
  return [h('p', { class: 'lede' }, late ? `${plural(late, 'source needs', 'sources need')} you` : 'Everything is current'),
    h('div', { class: 'route' }, stop('smartphone', 'Phone', live.ok ? `Live at ${clock(live.at)}` : live.at ? `Seen ${ago(live.at)}` : 'Not reached', live.ok), hop('every 3 h'),
      stop('laptop', 'Graphene', runs[0] ? `Synced ${ago(runs[0].t)}` : 'Never', runs[0] && Date.now() - runs[0].t < DAY / 2), hop('hourly'),
      stop('server', 'Plutonium', arrived ? `Got data ${ago(arrived)}` : 'Nothing yet', arrived && Date.now() - arrived < DAY / 2)),
    h('p', { class: 'note' }, 'A sync you run on Graphene shows here after the next hourly copy.'),
    h('ul', { class: 'checks' }, list.map((c) => h('li', { class: c.state }, tile(CHECK_ICONS[c.id]), h('div', {}, h('strong', {}, c.label), h('small', {}, c.every)),
      h('span', { class: 'age', title: c.at ? fullTime(c.at) : '' }, icon(needsYou(c) ? 'triangle-alert' : c.state === 'moving' ? 'arrow-right' : 'circle-check'), c.at ? capital(ago(c.at)) : c.id === 'sms-live' ? 'Off' : 'Never'),
      c.limit && c.at && h('i', { class: 'fresh', '--share': Math.min(1, (Date.now() - c.at) / c.limit), title: `${span((Date.now() - c.at) / 1e3)} old. Late after ${plural(Math.round(c.limit / 3600e3), 'hour')}.` }),
      needsYou(c) && h('div', { class: 'fix' }, c.fix, c.command && h('div', { class: 'command' }, h('code', {}, c.command), copyButton(c.command, 'Copy', 'copy')))))),
    h('p', { class: 'note' }, 'Photos, recordings and downloads are listed, not backed up. Open one from Files to save it.'),
    h('h2', {}, 'Recent syncs'), runs.length ? h('ul', { class: 'runs' }, runs.map((run) => h('li', {}, tile(run.failed.length ? 'triangle-alert' : run.transport === 'ssh' ? 'wifi' : 'monitor-smartphone', run.failed.length ? 'red' : 'grey'),
      h('span', {}, h('b', {}, Object.entries(run.sources).filter(([name, n]) => n && SOURCES[name]).map(([name, n]) => `${n.toLocaleString()} ${SOURCES[name]}`).join(', ') || 'Nothing new'), h('small', {}, run.transport === 'ssh' ? 'Wireless' : 'ADB', run.failed.length > 0 && `, failed: ${run.failed.join(', ')}`)), when(run.t)))) : empty('No syncs yet.')];
}

const views = { now, messages, calls, files, time, sync };
/** Which server answers each view needs, beyond the live snapshot. */
const NEEDS = { now: ['messages', 'sync', 'files'], messages: ['messages'], calls: ['messages'], files: ['files'], time: ['usage'], sync: ['sync', 'messages'] };

function render() {
  for (const a of document.querySelectorAll('nav a')) {
    const view = a.hash.slice(2);
    view === state.view ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
    a.classList.toggle('attention', view === 'sync' && !!data.sync && checks().some(needsYou));
  }
  document.title = state.view === 'now' ? 'Phone' : `${TITLES[state.view]} · Phone`;
  const input = /** @type {HTMLInputElement} */ ($('q'));
  if (input.value.trim() !== state.q) input.value = state.q; // trimmed: don't eat the space being typed
  input.parentElement.hidden = !(state.view in HINTS);
  input.placeholder = HINTS[state.view] ?? '';
  const note = $('status');
  note.className = busy ? 'busy' : live.ok ? '' : 'old';
  note.textContent = busy ? 'Checking the phone…' : live.ok ? `Live at ${clock(live.at)}` : live.error ? `${live.error}.${live.at ? ` Showing ${ago(live.at)}.` : ''}` : live.at ? `From ${ago(live.at)}` : '';
  $('refresh').disabled = busy;
  // Redrawing replaces the control in use, so put focus (and a sideways scroll) back on its successor.
  const active = document.activeElement?.closest('#view') ? document.activeElement.dataset.key : null;
  const slid = document.querySelector('.faces')?.scrollLeft ?? 0;
  // A removed picture goes on loading, and holds one of the browser's six connections, unless it loses its address.
  for (const img of document.querySelectorAll('.thumb img')) if (!img.complete) img.removeAttribute('src');
  $('view').replaceChildren(...[views[state.view]()].flat(Infinity).filter(Boolean));
  if (active) document.querySelector(`#view [data-key="${CSS.escape(active)}"]`)?.focus({ preventScroll: true });
  if (slid) document.querySelector('.faces')?.scrollTo(slid, 0);
  for (const need of NEEDS[state.view]) if (!(need in data) && !failed[need]) load(need);
}

// ---------------------------------------------------------------- loading

const loading = new Map();
async function get(path) {
  const response = await fetch(`api/${path}`, { cache: 'no-store' });
  if (!response.ok) throw new Error(`the server said ${response.status}`);
  return response.json();
}
/** Load once at a time per key; `again` replaces what is shown when the new answer arrives. */
function load(key, again = false) {
  if (loading.has(key) && !again) return loading.get(key);
  const request = get(key).then((value) => {
    if (loading.get(key) !== request) return; // a newer request will answer
    data[key] = key === 'files' ? value.map(fileRow).filter((f) => !f.name.startsWith('.')) : key === 'usage' ? { usage: value, days: usageDays(value) } : value;
    delete failed[key];
  }, (error) => { failed[key] = error.message; }).finally(() => {
    if (loading.get(key) === request) loading.delete(key);
    render();
  });
  loading.set(key, request);
  return request;
}

async function refresh() {
  if (busy) return;
  busy = true;
  render();
  try {
    live = await get('live');
  } catch (error) {
    live = { ...live, ok: false, error: navigator.onLine ? `Couldn’t reach Plutonium (${error.message})` : 'This device is offline' };
  }
  busy = false;
  for (const key of Object.keys(failed)) delete failed[key];
  render();
  for (const key of Object.keys(data)) load(key, true); // calls, SMS and files merge in what the phone just said
}

// ---------------------------------------------------------------- viewer

let gallery = [], position = 0;
function openViewer(list, file) {
  gallery = list;
  position = list.indexOf(file);
  showFile();
  /** @type {HTMLDialogElement} */ ($('viewer')).showModal();
}
function showFile() {
  const file = gallery[position];
  const tag = { photos: 'img', videos: 'video', audio: 'audio' }[file.kind];
  const note = h('p', {}, `Getting ${bytes(file.size)} from the phone…`);
  const media = h(tag, { src: fileUrl(file.path), controls: tag !== 'img', autoplay: tag !== 'img', alt: tag === 'img' ? file.name : null, playsinline: tag === 'video' });
  media.addEventListener(tag === 'img' ? 'load' : 'loadedmetadata', () => note.remove());
  media.addEventListener('error', () => { media.remove(); note.textContent = 'This didn’t open. The phone may be offline, or the browser may not support the format. Try Download.'; });
  $('viewer-name').replaceChildren(file.name, h('small', {}, [fullTime(file.t), bytes(file.size), file.note].filter(Boolean).join(' · ')));
  $('viewer-body').replaceChildren(note, media);
  const download = /** @type {HTMLAnchorElement} */ ($('viewer-download'));
  download.href = `${fileUrl(file.path)}&download=1`;
  download.download = file.name;
  $('viewer-previous').disabled = position === 0;
  $('viewer-next').disabled = position === gallery.length - 1;
}
const step = (by) => { if (gallery[position + by]) { position += by; showFile(); } };
$('viewer-previous').onclick = () => step(-1);
$('viewer-next').onclick = () => step(1);
$('viewer-close').onclick = () => $('viewer').close();
$('viewer').addEventListener('close', () => $('viewer-body').replaceChildren()); // stops playback and the transfer
$('viewer').addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLMediaElement) return; // arrows seek there
  if (event.key === 'ArrowLeft') step(-1);
  if (event.key === 'ArrowRight') step(1);
});

// ---------------------------------------------------------------- events

$('q').addEventListener('input', ({ target }) => { closed.clear(); change({ q: target.value.trim() }); });
$('refresh').onclick = refresh;
addEventListener('hashchange', () => { state = read(); shown = 100; render(); scrollTo(0, 0); });
addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey || $('viewer').open) return;
  if (event.target instanceof HTMLInputElement) { if (event.key === 'Escape') event.target.blur(); return; }
  if (event.target instanceof HTMLSelectElement) return;
  if (event.key === '/' && !$('q').parentElement.hidden) { event.preventDefault(); $('q').focus(); }
  if (event.key === 'r') refresh();
  if (VIEWS[Number(event.key) - 1]) location.hash = `#/${VIEWS[Number(event.key) - 1]}`;
});
// Coming back to the page checks again; an open page never polls, to spare the phone's battery.
document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - (live.at ?? 0) > 2 * 60e3) refresh(); });
const themeButton = $('theme');
const showTheme = (theme) => { themeButton.title = themeButton.ariaLabel = `Theme: ${window.theme.names[theme]} (change)`; };
showTheme(window.theme.get());
themeButton.onclick = () => showTheme(window.theme.next());

// The icons live in this page, not behind an external <use>: that is fetched again, and blinks, each time a view is redrawn.
try {
  const sprite = new DOMParser().parseFromString(await (await fetch('icons.svg')).text(), 'image/svg+xml').documentElement;
  sprite.setAttribute('hidden', '');
  document.body.prepend(document.adoptNode(sprite));
} catch { /* the words beside each icon still say it all */ }
render();
get('live?cached=1').then((snap) => { if (busy && snap.at) { live = { ...snap, ok: false, error: '' }; render(); } }, () => {});
refresh();
