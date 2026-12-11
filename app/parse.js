// @ts-check
// Conversation parser + safe Markdown renderer. Runs in a worker (no DOM) and on the main thread.
// Safety model: raw HTML is never passed through. Only a few attribute-less formatting tags and
// <details>/<summary> structure survive; everything else is escaped or converted to text. CSP
// (script-src 'self', img-src 'self' data:) is the backstop.
import { Marked } from '../shared/vendor/marked.esm.js';
import { richToMarkdown } from './vendor/rich-to-markdown.js';

export const PARSER_VERSION = 8;

// Keep in sync with ROLE_RE in acv.py. tests/parity.mjs checks both on real files.
const ROLE_RE = /^(#{1,2}) (User|Assistant|ChatGPT|Claude|Gemini|Codex|System|Tool|human|assistant)[ \t]*$/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const DETAILS_OPEN_RE = /^\s*<details\b/i;
const DETAILS_CLOSE_RE = /<\/details>\s*$/i;
const ROLES = { User: 'user', human: 'user', System: 'system', Tool: 'tool' }; // others: assistant
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

const INLINE_OK = /^<\/?(b|strong|i|em|u|s|del|ins|br|sup|sub|kbd|mark|small|code|wbr)\s*\/?>$/i;

export const escapeHtml = (/** @type {string} */ s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/** Return [{line, role, label}] for message headings, skipping fenced code and <details>. */
export function roleLines(/** @type {string} */ text) {
  const out = [];
  let fence = '', depth = 0, level = 0;
  const lines = text.split('\n');
  for (let no = 0; no < lines.length; no++) {
    const line = lines[no];
    let m;
    if (fence) {
      if ((m = CLOSE_RE.exec(line)) && m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
      continue;
    }
    if ((m = FENCE_RE.exec(line))) { fence = m[1]; continue; }
    if (DETAILS_OPEN_RE.test(line)) depth++;
    if (DETAILS_CLOSE_RE.test(line)) depth = Math.max(0, depth - 1);
    if (depth || no === 0 || !(m = ROLE_RE.exec(line))) continue;
    if (!level) level = m[1].length;
    if (m[1].length === level) out.push({ line: no, role: ROLES[m[2]] ?? 'assistant', label: m[2] });
  }
  return out;
}

/** Title, link, created, updated, model from either header style. */
export function readHeader(/** @type {string} */ text) {
  /** @type {Record<string,string>} */
  const meta = {};
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---\n', 4);
    for (const m of text.slice(4, end < 0 ? 0 : end).matchAll(/^(title|date|source|created|updated|model): (.+)$/gm)) {
      let v = m[2].trim();
      if (v.startsWith('"')) try { v = JSON.parse(v); } catch {}
      meta[{ source: 'link', date: 'updated' }[m[1]] ?? m[1]] = v;
    }
    return meta;
  }
  const head = text.slice(0, 6000);
  const title = /^# (.*)\n/.exec(head);
  if (title) meta.title = title[1].trim();
  for (const m of head.split('\n## ')[0].matchAll(/^- (Link|Created|Updated|Model): (.+)$/gm)) meta[m[1].toLowerCase()] = m[2].trim();
  return meta;
}

/** Shared normalizer for legacy raw assistant exports. */
export const cleanComponents = (md) => richToMarkdown(md, {}, { wrappers: false });
/** Like cleanComponents, but keeps `<writing-block data-markdown>` etc. so they render as panels. */
export const keepWrappers = (/** @type {string} */ md) => richToMarkdown(md, {}, { wrappers: true });
/** The Markdown normalizer for a message: ChatGPT replies hold UI components; everything else is as written. */
export const prepareFor = (/** @type {string} */ role, /** @type {string} */ source) =>
  role === 'assistant' && source === 'chatgpt' ? keepWrappers : (/** @type {string} */ s) => s;

// ------------------------------------------------------------------ tag sections
// Lone-line tags like `<EMAIL>` … `</EMAIL>` (pasted context in prompts) and `<writing-block data-markdown>` …
// (ChatGPT's components) become labelled sections. Standard HTML stays escaped text.
const HTML_TAGS = new Set(('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite ' +
  'code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 ' +
  'h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav ' +
  'noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script search section select ' +
  'slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ' +
  'ul var video wbr svg math g path rect circle line polyline polygon text defs use symbol').split(' '));
const ATTRS = String.raw`(?:\s+[\w.:-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?)*\s*`;
const OPEN_TAG = new RegExp(String.raw`^<([A-Za-z][\w.:-]*)(${ATTRS})>$`);
const CLOSE_TAG = /^<\/([A-Za-z][\w.:-]*)\s*>$/;
const TAG_LINE = new RegExp(String.raw`^((?: {0,3}>[ \t]?)*) {0,3}(<[A-Za-z][\w.:-]*${ATTRS}>|<\/[A-Za-z][\w.:-]*\s*>)[ \t]*$`);
const isCustom = (/** @type {string} */ name) => !HTML_TAGS.has(name.toLowerCase());

/** Put blank lines around lone custom tag lines (keeping blockquote markers) so each lexes as its own HTML block. */
function spaceTags(/** @type {string} */ md) {
  if (!md.includes('<')) return md;
  const lines = md.split('\n'), out = [];
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (fence) {
      if ((m = CLOSE_RE.exec(line)) && m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
      out.push(line);
      continue;
    }
    if ((m = FENCE_RE.exec(line))) { fence = m[1]; out.push(line); continue; }
    m = TAG_LINE.exec(line);
    const name = m && /^<\/?([A-Za-z][\w.:-]*)/.exec(m[2])?.[1];
    if (!m || !name || !isCustom(name)) { out.push(line); continue; }
    const blank = m[1].trimEnd();
    const isBlank = (/** @type {string | undefined} */ l) => l === undefined || !l.replace(/[\s>]/g, '');
    if (!isBlank(out.at(-1))) out.push(blank);
    out.push(line);
    if (!isBlank(lines[i + 1])) out.push(blank);
  }
  return out.join('\n');
}

/** A short label from a tag's attributes: `name="x"` / `title="x"` / the first value. */
function tagLabel(/** @type {string} */ name, /** @type {string} */ attrs) {
  if (name === 'writing-block') return 'Writing';
  const vals = Object.fromEntries([...attrs.matchAll(/([\w.:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+)))?/g)]
    .map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '']));
  const v = vals.name ?? vals.title ?? vals.id ?? Object.values(vals).find((x) => x && !/^https?:/.test(x) && x.length < 60) ?? '';
  return v ? `${name} · ${v}` : name;
}

/**
 * Replace each matched `<tag>` … `</tag>` run of HTML tokens (also inside blockquotes and list items) with a `tag` token.
 * `counter.k` numbers the copyable ones in document order so the UI can find their Markdown again.
 */
function groupTags(/** @type {any[]} */ tokens, counter = { k: 0, copy: false }) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const open = t.type === 'html' && OPEN_TAG.exec(t.text.trim());
    if (open && isCustom(open[1])) {
      const name = open[1];
      let depth = 1, j = i + 1;
      for (; j < tokens.length; j++) {
        const u = tokens[j];
        if (u.type !== 'html') continue;
        const s = u.text.trim();
        if (OPEN_TAG.exec(s)?.[1] === name) depth++;
        else if (CLOSE_TAG.exec(s)?.[1] === name && !--depth) break;
      }
      if (j < tokens.length) {
        const wrapper = /\bdata-markdown\b/.test(open[2]);
        const kind = name === 'writing-block' ? 'write' : wrapper ? 'ui' : 'paste';
        const inner = tokens.slice(i + 1, j);
        const k = kind === 'ui' ? -1 : counter.k++;
        out.push({ type: 'tag', raw: tokens.slice(i, j + 1).map((x) => x.raw).join(''), md: inner.map((x) => x.raw).join('').trim(),
          name, kind, k, copy: !!counter.copy && k >= 0, label: kind === 'ui' ? '' : tagLabel(name, open[2]), title: kind === 'paste' ? open[2].trim() : '', tokens: groupTags(inner, counter) });
        i = j;
        continue;
      }
    }
    if (t.type === 'blockquote') t.tokens = groupTags(t.tokens, counter);
    if (t.type === 'list') for (const item of t.items) item.tokens = groupTags(item.tokens, counter);
    out.push(t);
  }
  return out;
}

/** The Markdown inside the k-th copyable tag section of a message, as `renderBlocks` numbered them. */
export function tagMarkdown(/** @type {string} */ md, /** @type {number} */ k, prepare = cleanComponents) {
  /** @type {string | undefined} */
  let found;
  const walk = (/** @type {any[]} */ list) => {
    for (const t of list) {
      if (found !== undefined) return;
      if (t.type === 'tag' && t.k === k) found = t.md;
      else if (t.tokens) walk(t.tokens);
      else if (t.items) walk(t.items);
    }
  };
  walk(groupTags(marked.lexer(spaceTags(guardHuge(prepare(md))))));
  return found;
}

/**
 * marked's inline lexer is super-linear on huge paragraphs (e.g. a 370 KB pasted data dump takes ~0.5 s).
 * Show any blank-line-free run over HUGE chars, outside fences, as preformatted text instead.
 */
const HUGE = 20000;
function guardHuge(/** @type {string} */ md) {
  if (md.length < HUGE) return md;
  const out = [], para = [];
  let fence = '', size = 0;
  const flush = () => {
    if (size > HUGE) out.push('`````text', ...para, '`````');
    else out.push(...para);
    para.length = size = 0;
  };
  for (const line of md.split('\n')) {
    let m;
    if (fence) {
      if ((m = CLOSE_RE.exec(line)) && m[1][0] === fence[0] && m[1].length >= fence.length) fence = '';
      out.push(line);
      continue;
    }
    if ((m = FENCE_RE.exec(line))) { flush(); fence = m[1]; out.push(line); continue; }
    if (!line.trim()) { flush(); out.push(line); continue; }
    para.push(line.replace(/`{5,}/g, '````'));
    size += line.length;
  }
  flush();
  return out.join('\n');
}

/** Split a conversation file into header, preamble and messages. */
export function splitConversation(/** @type {string} */ text) {
  text = text.replace(/\r\n/g, '\n').replace(/^﻿/, '');
  const meta = readHeader(text);
  const roles = roleLines(text);
  const lines = text.split('\n');
  let start = 0;
  if (text.startsWith('---\n')) start = text.slice(0, text.indexOf('\n---\n', 4) + 5).split('\n').length - 1;
  else start = lines.findIndex((l, i) => i > 0 && l.startsWith('## ')); // after "# Title" + "- Key: value" list
  const first = roles[0]?.line ?? lines.length;
  const preamble = start >= 0 && start < first ? lines.slice(start, first).join('\n').trim() : '';
  const messages = roles.map((r, i) => {
    let body = lines.slice(r.line + 1, roles[i + 1]?.line ?? lines.length).join('\n').trim();
    let time = '';
    const t = /^_(\d{4}-\d\d-\d\dT[\d:.]+Z?)_\s*(\n|$)/.exec(body);
    if (t) { time = t[1]; body = body.slice(t[0].length).trim(); }
    return { role: r.role, label: r.label, time, md: body };
  });
  // No role headings: the whole body is one message (summaries, single saved replies).
  if (!messages.length) messages.push({ role: 'assistant', label: 'Text', time: '', md: preamble });
  return { meta, preamble: roles.length ? preamble : '', messages };
}

// ------------------------------------------------------------------ rendering

const safeHref = (/** @type {string} */ href) => {
  try {
    const url = new URL(href);
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : '';
  } catch { return ''; }
};

const marked = new Marked({
  gfm: true,
  extensions: [{
    name: 'tag',
    renderer(/** @type {any} */ t) {
      const body = this.parser.parse(t.tokens);
      if (t.kind === 'ui') return `<section class="tag t-ui">${body}</section>`;
      const copy = t.copy ? `<button class="tag-copy" data-act="tag-copy" data-k="${t.k}" aria-label="Copy ${escapeHtml(t.label)} as Markdown" title="Copy as Markdown"><svg class="i"><use href="icons.svg#copy"/></svg></button>` : '';
      return `<section class="tag t-${t.kind}" data-tag="${escapeHtml(t.name)}"><div class="tag-h"><span class="tag-name"${t.title ? ` title="${escapeHtml(t.title)}"` : ''}>${escapeHtml(t.label)}</span>${copy}</div>${body}</section>`;
    },
  }],
  renderer: {
    // Block HTML always becomes one element so each top-level block is a countable paragraph anchor.
    html({ text, block }) {
      const t = text.trim();
      const ok = INLINE_OK.test(t) ? t.replace(/\s+/g, '').toLowerCase().replace('<br/>', '<br>') : '';
      if (!block) return ok || escapeHtml(text);
      return ok ? `<p>${ok}</p>` : `<p class="raw">${escapeHtml(t)}</p>`;
    },
    link({ href, title, tokens }) {
      const label = this.parser.parseInline(tokens);
      const url = safeHref(href);
      if (!url) return label;
      return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"${title ? ` title="${escapeHtml(title)}"` : ''}>${label}</a>`;
    },
    // Never auto-load remote images (privacy). Show a link instead.
    image({ href, text }) {
      const url = safeHref(href);
      const label = `<span class="img-ref">🖼 ${escapeHtml(text || 'image')}</span>`;
      return url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label;
    },
    code({ text, lang }) {
      const language = (lang || '').split(/\s/)[0].replace(/[^\w+#.-]/g, '');
      return `<pre data-lang="${escapeHtml(language)}"><code>${escapeHtml(text)}</code></pre>`;
    },
    table(token) {
      const cell = (/** @type {any} */ c, /** @type {string} */ tag) =>
        `<${tag}${c.align ? ` class="al-${c.align}"` : ''}>${this.parser.parseInline(c.tokens)}</${tag}>`;
      const head = `<tr>${token.header.map((c) => cell(c, 'th')).join('')}</tr>`;
      const body = token.rows.map((row) => `<tr>${row.map((c) => cell(c, 'td')).join('')}</tr>`).join('');
      return `<div class="table-wrap"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
    },
    checkbox({ checked }) { return checked ? '☑ ' : '☐ '; },
  },
});

/** Classify a <details> block for styling and Results-only filtering. */
const detailsKind = (/** @type {string} */ summary) =>
  /^Called tool:/i.test(summary) ? 'tool' : /^Attachment:/i.test(summary) ? 'attach' : 'think';

const countWords = (/** @type {string} */ s) => (s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []).length;

/**
 * Group top-level tokens into blocks. <details> … </details> (possibly spanning many tokens) becomes one
 * block whose body is kept as Markdown and rendered lazily when opened (tool logs dominate file size).
 * @returns {{blocks: string[], details: string[], prose: string, detailsWords: number, codeLines: number, lastDetails: number}}
 */
export function renderBlocks(/** @type {string} */ md, prepare = cleanComponents) {
  const tokens = groupTags(marked.lexer(spaceTags(guardHuge(prepare(md)))), { k: 0, copy: true });
  const blocks = [], details = [];
  let prose = '', detailsWords = 0, codeLines = 0, lastDetails = -1;
  const addDetails = (/** @type {string} */ summary, /** @type {string} */ body) => {
    const kind = detailsKind(summary);
    const k = details.push(body) - 1;
    const words = countWords(body);
    detailsWords += words;
    lastDetails = blocks.length;
    blocks.push(`<details class="d-${kind}" data-d="${k}"><summary><span class="d-label">${escapeHtml(summary)}</span>` +
      `<span class="d-size">${body.trim() ? `${words.toLocaleString('en-US')} words` : 'empty'}</span></summary></details>`);
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type === 'space') continue;
    const open = tok.type === 'html' && /^\s*<details\b[^>]*>/i.exec(tok.text);
    if (open) {
      const summary = (/<summary>([\s\S]*?)<\/summary>/i.exec(tok.text)?.[1] ?? 'Details').replace(/<[^>]*>/g, '').trim();
      let rest = tok.raw.replace(/^\s*<details\b[^>]*>/i, '').replace(/<summary>[\s\S]*?<\/summary>/i, '');
      let depth = 1, body = '';
      if (/<\/details>\s*$/i.test(rest)) { body = rest.replace(/<\/details>\s*$/i, ''); depth = 0; }
      else body = rest;
      while (depth && ++i < tokens.length) {
        const t = tokens[i];
        if (t.type === 'html' && /^\s*<details\b/i.test(t.text)) depth++;
        if (t.type === 'html' && /<\/details>\s*$/i.test(t.text)) {
          depth--;
          if (!depth) { body += t.raw.replace(/<\/details>\s*$/i, ''); break; }
        }
        body += t.raw;
      }
      addDetails(summary || 'Details', body.trim());
      continue;
    }
    if (tok.type === 'code' && /^thinking\b/.test(tok.lang ?? '')) { addDetails('Thinking', tok.text); continue; }
    if (tok.type === 'code') codeLines += tok.text.split('\n').length;
    else prose += (tok.type === 'tag' ? tok.md : tok.raw) + '\n';
    blocks.push(marked.parser([tok]));
  }
  return { blocks, details, prose, detailsWords, codeLines, lastDetails };
}

/** Render Markdown (e.g. a details body) to safe HTML. */
export const renderMarkdown = (/** @type {string} */ md, prepare = cleanComponents) =>
  marked.parser(groupTags(marked.lexer(spaceTags(prepare(md)))));

/** Plain first line for previews / prompt lists. */
export function preview(/** @type {string} */ md, max = 240) {
  const text = md.replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]+>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|~]+/g, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

/** djb2 hash for detecting changed messages. */
export const hash = (/** @type {string} */ s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (h * 33) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
};

/**
 * Parse a conversation file into the common format.
 * Message ids are positional (`m0`, `m1`, …): appends keep earlier ids stable.
 */
export function parseConversation(/** @type {string} */ text, /** @type {string} */ source) {
  const { meta, preamble, messages } = splitConversation(text);
  const msgs = messages.map((m) => {
    const r = renderBlocks(m.md, prepareFor(m.role, source));
    const words = countWords(r.prose);
    return {
      role: m.role, label: m.label, time: m.time, md: m.md, h: hash(m.md),
      html: r.blocks.join('\n'), nBlocks: r.blocks.length, details: r.details, nDetails: r.details.length,
      words, codeLines: r.codeLines, detailsWords: r.detailsWords, chars: r.prose.length,
      preview: preview(r.prose || m.md),
      // Results-only: assistant blocks before the last tool/thinking block are interim commentary, but only if
      // an answer follows it. A reply that ends in a tool call keeps all its prose.
      interimUntil: m.role === 'assistant' && r.lastDetails >= 0 && r.lastDetails < r.blocks.length - 1 ? r.lastDetails : -1,
      last: false,
    };
  });
  // The final assistant message of each turn (before the next user prompt) is the "result".
  msgs.forEach((m, i) => { m.last = m.role !== 'user' && (msgs[i + 1]?.role ?? 'user') === 'user'; });
  const uuid = UUID_RE.exec(meta.link ?? '');
  return {
    v: PARSER_VERSION, source, title: meta.title ?? '', url: meta.link?.startsWith('https://') ? meta.link : '',
    model: meta.model ?? '', created: meta.created ?? '', updated: meta.updated ?? '', uuid: uuid?.[0].toLowerCase() ?? '',
    preamble: preamble ? renderMarkdown(preamble) : '', msgs,
  };
}
