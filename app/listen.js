// @ts-check
// Listen view: renders responses from the offline cache as one plain article for Edge Read Aloud.
// #c=<id>&s=one|from&m=<i>&p=<include prompts>&r=<results only>   or   #feed=1&h=<hours>&p=..
import * as db from './db.js';
import { renderSpeech } from './speech.js';

const params = new URLSearchParams(location.hash.slice(1));
const includePrompts = params.get('p') !== '0';
const results = params.get('r') === '1';
const WPM = 170;
const SOURCES = { chatgpt: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', codex: 'Codex', 'claude-code': 'Claude Code' }; // as in app.js

function element(/** @type {string} */ tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

/** Pick message indices for a scope. */
function pick(/** @type {any} */ model, /** @type {string} */ scope, /** @type {number} */ m) {
  const all = model.msgs.map((/** @type {any} */ _, /** @type {number} */ i) => i);
  if (scope === 'from') return all.filter((i) => i >= m);
  if (scope !== 'one' && scope !== 'unread') return all;
  // Include the prompt for the first selected response even when it falls before the start.
  let prompt = Math.min(m, all.length - 1);
  while (prompt >= 0 && model.msgs[prompt]?.role !== 'user') prompt--;
  return all.filter((i) => i === prompt || (scope === 'one' ? i === m : i >= m));
}

async function section(/** @type {any} */ model, /** @type {number[]} */ idx) {
  const raw = model.source === 'chatgpt' ? await db.get('raw', model.id) : null;
  const content = document.createDocumentFragment();
  let words = 0, n = 0;
  for (const i of idx) {
    const msg = model.msgs[i];
    const prompt = msg.role === 'user';
    if (msg.role === 'tool' || (prompt ? !includePrompts : results && !msg.last)) continue;
    const spoken = renderSpeech(msg.html, {
      raw: raw?.md?.[i], source: model.source, prompt, results: !prompt && results, interimUntil: msg.interimUntil,
    });
    if (!spoken.fragment.textContent?.trim()) continue;
    words += spoken.words;
    if (prompt) {
      if (n++) content.append(element('hr'));
      const quote = element('blockquote');
      quote.append(spoken.fragment);
      content.append(element('h2', 'Prompt'), quote);
      words++;
    } else {
      content.append(spoken.fragment);
    }
  }
  return { content, words };
}

async function main() {
  const article = /** @type {HTMLElement} */ (document.getElementById('article'));
  const back = /** @type {HTMLAnchorElement} */ (document.getElementById('back'));
  if (params.get('feed')) {
    const hours = Number(params.get('h') ?? 24);
    const since = hours ? Date.now() - hours * 3600e3 : 0;
    const [entries, states] = await Promise.all([db.getAll('index'), db.getAll('state')]);
    const readById = new Map(states.map((s) => [s.id, s.f?.read?.v]));
    const list = entries.filter((e) => {
      const r = readById.get(e.id);
      return r && (r.m || e.n - 1 > (r.u ?? -1)) && (e.updated || e.mtime) >= since;
    }).sort((a, b) => (a.updated || a.mtime) - (b.updated || b.mtime));
    const content = document.createDocumentFragment();
    let words = 0, missing = 0, included = 0;
    for (const e of list) {
      const model = await db.get('convs', e.id);
      if (!model) { missing++; continue; }
      const from = (readById.get(e.id).u ?? -1) + 1;
      const s = await section(model, pick(model, 'unread', from));
      if (!s.words) continue;
      included++;
      words += s.words;
      content.append(element('h1', model.title || e.title), element('p', SOURCES[e.source] ?? e.source, 'meta'), s.content, element('hr'));
    }
    document.title = `Listen: unread feed`;
    const status = `Unread from ${included} chats · about ${Math.round(words / WPM)} minutes` +
      (missing ? ` · ${missing} not cached offline` : '');
    article.replaceChildren(element('p', status, 'meta'), included ? content : element('p', 'Nothing unread.'));
    back.href = `./#/feed?h=${hours}`;
    return;
  }
  const id = params.get('c') ?? '';
  const model = await db.get('convs', id);
  back.href = `./#/c/${encodeURIComponent(id)}`;
  if (!model) {
    article.replaceChildren(element('p', 'This chat is not cached on this device. Open it in the app first.'));
    return;
  }
  const scope = params.get('s') ?? 'from';
  const m = Number(params.get('m') ?? 0);
  const s = await section(model, pick(model, scope, m));
  const label = { one: 'One response', from: 'From here' }[scope] ?? '';
  document.title = `Listen: ${model.title}`;
  article.replaceChildren(element('h1', model.title || 'Untitled'),
    element('p', `${SOURCES[model.source] ?? model.source} · ${label} · about ${Math.max(1, Math.round(s.words / WPM))} min`, 'meta'),
    s.words ? s.content : element('p', 'Nothing to read here.'));
}

main();
