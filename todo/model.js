// Pure functions: the server's items plus this device's unsynced operations give what the screen shows.
// No DOM here, so tests can run in Node.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DATE = '(\\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\\d{4})';
export const OPEN = new Set([' ', '>', '.']);

export const fmtDate = (iso) => { const [y, m, d] = iso.split('-').map(Number); return `${String(d).padStart(2, '0')} ${MONTHS[m - 1]} ${y}`; };
export const isoDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
export const addDays = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return isoDate(d); };
export const daysBetween = (a, b) => Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 864e5);

export function newId() {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), (n) => alphabet[n % alphabet.length]).join('');
}
export const opId = () => `${Date.now().toString(36)}-${newId()}${newId()}`;

export const isOpen = (item) => OPEN.has(item.state) && !item.skip && ['queue', 'inbox', 'suggested'].includes(item.section) && item.parent_open !== false;
export const keyOf = (item) => item.id || (item.parent ? `fp:${item.parent}:${item.fp}` : 'fp:' + item.fp);

// What the editor shows: the first line without its box, then details relative to the item.
export function source(item) {
  const pad = ' '.repeat((item.indent ?? 2) + 2);
  const body = (item.body || '').split('\n').map((line) => line.startsWith(pad) ? line.slice(pad.length) : line.trimStart()).join('\n').replace(/\n+$/, '');
  return item.text + (body.trim() ? '\n' + body : '');
}

// The leading "P2: By 11 Dec 2026? " prefix is shown as pills; the rest of the text stays verbatim.
export function displayText(item) {
  let text = item.text;
  if (item.skip) text = text.replace(/^#(SKIP|DROP|Drop|Skip)\b[ :]*/, '').replace(item.reason ? item.reason : '\u0000', '').replace(/^\.\s*/, '');
  text = text.replace(/^P[0-3]:\s+/, '');
  text = text.replace(new RegExp(`^(?:[^\\w\\s]{1,3} )?${DATE}\\.\\s*`), (m) => m.match(/^[^\w\s]{1,3} /)?.[0] ?? '');
  text = text.replace(new RegExp(`^(?:On|By) ${DATE}(?: \\d{1,2}(?::\\d{2})?\\s?(?:am|pm)?)?\\??\\.?\\s*`, 'i'), '');
  text = text.replace(new RegExp(`^(?:On|By) ${DATE}(?: \\d{1,2}(?::\\d{2})?)?\\??\\.?\\s*`, 'i'), '');
  return text.trim() || item.text;
}

// "#SKIP reason. " + "P1: " + one leading date phrase + the rest. Mirrors the server's split_prefix.
const DATE_PHRASE = new RegExp(`^(?:([^\\w\\s]{1,3}) )?(?:(?:On|By) )?${DATE}(?:,? (?:at )?\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)?)?\\??\\.?\\s*`, 'i');
export function splitPrefix(text) {
  let body = text.trim(), skip = '', pri = '', date = '', emoji = '';
  const sk = body.match(/^#(SKIP|DROP|Drop|Skip)\b[ :]*/);
  if (sk) {
    const after = body.slice(sk[0].length);
    const lead = after.search(new RegExp(`(?:^|(?<=\\s))(?:P[0-3]: |(?:[^\\w\\s]{1,3} )?${DATE}\\.|By |On |@)`));
    const dm = lead < 0 ? after.match(/^([^.\n]{1,120})\.\s+(?=\S)/) : null;
    const cut = sk[0].length + (lead >= 0 ? lead : dm ? dm[0].length : 0);
    skip = body.slice(0, cut); body = body.slice(cut);
  }
  const p = body.match(/^P[0-3]: /);
  if (p) { pri = p[0]; body = body.slice(pri.length); }
  const d = body.match(DATE_PHRASE);
  if (d && d[0]) { date = d[0]; emoji = d[1] ? d[1] + ' ' : ''; body = body.slice(d[0].length); }
  return { skip, pri, date, emoji, rest: body };
}

// start: the plain `DATE.` phrase, which also defers the task while it is in the future.
const fmtPhrase = (kind, iso, at, estimated) => kind === 'start' ? `${fmtDate(iso)}. ` : kind === 'on' ? `On ${fmtDate(iso)}${at ? ' ' + at : ''}. ` : `By ${fmtDate(iso)}${estimated ? '?' : '.'} `;

export function setDue(text, { kind, date, at, estimated, captured }) {
  const s = splitPrefix(text);
  let rest = s.rest.replace(new RegExp(`\\bOn ${DATE}(?:,? (?:at )?\\d{1,2}(?::\\d{2})?\\s?(?:am|pm)?)?\\.?`, 'i'), '')
    .replace(new RegExp(`\\bBy ${DATE}\\??\\.?`), '').replace(/\s{2,}/g, ' ').trim();
  const phrase = kind && date ? fmtPhrase(kind, date, at, estimated) : captured ? `${fmtDate(captured)}. ` : '';
  return s.skip + s.pri + s.emoji + phrase + rest;
}

export function setPriority(text, priority) {
  const s = splitPrefix(text);
  return s.skip + (priority == null ? '' : `P${priority}: `) + s.date + s.rest;
}

export function setMention(text, { add, remove }) {
  const s = splitPrefix(text);
  let body = s.pri + s.date + s.rest;
  if (remove) body = body.replace(new RegExp(`\\s?(?<![\\w/.])@${remove}\\b`), '').trim();
  if (add && !new RegExp(`(?<![\\w/.])@${add}\\b`).test(body)) {
    const head = s.pri + s.date;
    body = head + `@${add} ` + body.slice(head.length);
  }
  return s.skip + body;
}

// A date, priority or @tag operation applied to a task's first line. The app shows saved tasks this way before the
// server answers, and builds the task being added the same way.
export function retext(text, op, captured) {
  if (op.type === 'due') return setDue(text, { ...op, captured: captured || capturedOf(text) });
  if (op.type === 'priority') return setPriority(text, op.priority);
  if (op.type === 'mention') return setMention(text, op);
  return text;
}

// The date a task was captured, if its text still says.
export function capturedOf(text) {
  const s = splitPrefix(text);
  const m = s.date.match(new RegExp(`^(?:[^\\w\\s]{1,3} )?${DATE}\\.`));
  return m ? `${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}` : null;
}

// An inline "#RESULT what came of it" at the end of the task line: like #SKIP's reason, but for finished tasks.
// (Agents put theirs on a detail line instead; those are left alone.)
const RESULT_RE = /\s*#RESULT\b:?\s*(.*)$/;
export const resultOf = (text) => text.match(RESULT_RE)?.[1].trim() ?? '';
export const setResult = (text, value) => text.replace(RESULT_RE, '') + (value.trim() ? ` #RESULT ${value.trim()}` : '');

export function ref(item, rev) {
  return { id: item.id || undefined, fp: item.fp, text: item.text, base: rev, line: item.line, ...(item.parent ? { parent: item.parent } : {}) };
}

// Apply this device's unsynced operations to a copy of the server's items, approximately, for display.
export function project(state, outbox, today) {
  if (!state) return [];
  let items = state.items.map((item) => ({ ...item }));
  const find = (r) => items.find((i) => (r.id && i.id === r.id) || (!r.id && i.fp === r.fp && (!r.parent || i.parent === (r.parent.id || r.parent))))
    ?? items.find((i) => r.fp && i.fp === r.fp);
  // An undone operation still waiting to be sent shows as if it never happened.
  const undone = new Set(outbox.filter((o) => o.type === 'undo').map((o) => o.target));
  for (const op of outbox) {
    if (undone.has(op.id)) continue;
    const item = op.task && find(op.task);
    if (op.task?.id && item && !item.id) {
      const oldKey = keyOf(item);
      item.id = op.task.id;
      for (const child of items) if (child.parent === oldKey) child.parent = item.id;
    }
    const mark = (i) => { i.pending = true; };
    switch (op.type) {
      case 'add': {
        const text = op.new.text.split('\n')[0];
        const parent = op.new.parent && find(op.new.parent);
        const indent = parent ? (parent.indent ?? 2) + 2 : 2;
        const pad = ' '.repeat(indent + 2);
        const body = op.new.text.split('\n').slice(1).map((l) => pad + l).join('\n');
        const section = parent ? parent.section : op.new.section;
        const added = { id: op.new.id, fp: op.new.id, key: op.new.id, state: op.new.state ?? ' ', text, body, section,
          group: parent ? parent.group : section, month: parent ? parent.month : '', line: 0, indent, pending: true,
          ...(parent ? { parent: keyOf(parent), parent_text: parent.text, parent_open: isOpen(parent) } : {}),
          ...parseMeta(text) };
        if (parent) {
          const pKey = keyOf(parent);
          const after = op.new.after && find(op.new.after);
          const before = op.new.before && find(op.new.before);
          let at = items.indexOf(parent) + 1;
          if (after && after.parent === pKey) at = items.indexOf(after) + 1;
          else if (before && before.parent === pKey) at = items.indexOf(before);
          else if (op.new.at === 'end') {
            const last = items.findLastIndex((i) => i.parent === pKey);
            at = (last >= 0 ? last : items.indexOf(parent)) + 1;
          }
          items.splice(at, 0, added);
        } else {
          const at = items.findIndex((i) => !i.parent && i.section === section && isOpen(i));
          items.splice(at < 0 ? 0 : at, 0, added);
        }
        break;
      }
      case 'state':
        if (!item) break;
        mark(item);
        if (item.parent) { item.state = op.to; delete item.skip; delete item.reason; }
        else if (op.to === 'x') { item.from = item.section; item.state = 'x'; item.section = 'done'; item.done = today; delete item.skip; }
        else if (item.section === 'done' || item.skip) { item.state = op.to; item.section = item.from || 'queue'; delete item.skip; delete item.done; place(items, item, op.after_key); }
        else item.state = op.to;
        break;
      case 'undo': {
        // A quick reversal of a change the server already has: show the state from before it until the server answers.
        const r = op.restore;
        if (!item || !r) break;
        mark(item);
        item.state = r.state;
        item.section = r.section;
        if (r.skip) { item.skip = r.skip; item.reason = r.reason || ''; } else { delete item.skip; delete item.reason; }
        if (r.done) item.done = r.done; else delete item.done;
        break;
      }
      case 'skip': case 'reject':
        if (!item) break;
        mark(item);
        if (!item.parent && !item.skip) { item.from = item.section; item.section = 'done'; item.done = today; }
        item.skip = item.skip || op.tag || 'SKIP'; item.reason = op.reason || '';
        break;
      case 'unskip':
        if (!item) break;
        mark(item); delete item.skip; delete item.reason;
        if (!item.parent) { item.section = item.from || 'queue'; delete item.done; place(items, item, op.after_key); }
        break;
      case 'edit':
        if (!item) break;
        mark(item); {
          const [first, ...rest] = op.text.split('\n');
          const pad = ' '.repeat((item.indent ?? 2) + 2);
          item.text = first; item.body = rest.map((l) => pad + l).join('\n') + (rest.length ? '\n' : '');
          Object.assign(item, clearMeta(item), parseMeta(first));
        }
        break;
      case 'move': {
        if (!item) break;
        mark(item);
        const k = keyOf(item);
        const block = [item, ...items.filter((i) => i.parent === k)];
        items = items.filter((i) => i !== item && i.parent !== k);
        if (op.parent) {
          let p = find(op.parent);
          if (p?.parent) p = items.find((i) => keyOf(i) === p.parent) || p;
          if (p) {
            const pKey = keyOf(p);
            item.parent = pKey; item.indent = (p.indent ?? 2) + 2; item.section = p.section;
            const before = op.before && find(op.before);
            const after = !before && op.after && find(op.after);
            let at = -1;
            if (before && before.parent === pKey) at = items.indexOf(before);
            else if (after && after.parent === pKey) at = items.indexOf(after) + 1;
            else if (op.at === 'top') at = items.indexOf(p) + 1;
            else {
              const last = items.findLastIndex((i) => i.parent === pKey);
              at = (last >= 0 ? last : items.indexOf(p)) + 1;
            }
            items.splice(at, 0, ...block);
          }
        } else {
          delete item.parent; delete item.parent_text; delete item.parent_open; delete item.parent_deferred;
          item.indent = 2;
          item.section = op.section || item.section;
          const topOf = (t) => t && (t.parent ? items.find((i) => keyOf(i) === t.parent) : t);
          if (op.before) {
            const t = topOf(find(op.before));
            items.splice(t ? items.indexOf(t) : 0, 0, ...block);
          } else if (op.after) {
            const t = topOf(find(op.after));
            if (t) {
              const tk = keyOf(t);
              const end = items.findLastIndex((i) => i === t || i.parent === tk);
              items.splice(end + 1, 0, ...block);
            } else items.splice(0, 0, ...block);
          } else {
            const at = items.findIndex((i) => !i.parent && i.section === item.section && isOpen(i));
            items.splice(at < 0 ? 0 : at, 0, ...block);
          }
        }
        break;
      }
      case 'due': case 'priority': case 'mention':
        if (!item) break;
        mark(item);
        item.text = retext(item.text, op, item.captured);
        Object.assign(item, clearMeta(item), parseMeta(item.text));
        break;
      case 'schedule':
        if (!item) break;
        mark(item); item.on = op.on || undefined; item.at = op.at || undefined;
        break;
      case 'deadline':
        if (!item) break;
        mark(item); item.by = op.by || undefined; item.estimated = !!op.estimated;
        break;
      case 'delegate':
        if (!item) break;
        mark(item); item.agents = op.agent ? [op.agent] : [];
        break;
      case 'keep':
        if (!item) break;
        mark(item); item.tags = [...(item.tags || []), 'KEEP']; delete item.expired;
        break;
      case 'accept':
        if (!item) break;
        mark(item); item.section = 'queue'; moveTop(items, item);
        break;
      case 'delete':
        if (item) { const k = keyOf(item); items = items.filter((i) => i !== item && i.parent !== k); }
        break;
      default:
    }
  }
  const byKey = new Map(items.filter((i) => !i.parent).map((i) => [keyOf(i), i]));
  for (const i of items) {
    if (!i.parent) continue;
    const p = byKey.get(i.parent);
    if (!p) continue;
    i.section = p.section;
    i.parent_text = p.text;
    i.parent_open = p.state === null ? (!p.skip && ['queue', 'inbox', 'suggested'].includes(p.section)) : isOpen(p);
    if (p.state === null) i.parent_note = true; else delete i.parent_note;
    const pDef = today && (p.state === null ? (!!p.captured && p.captured > today) : isDeferred(p, today));
    if (pDef) i.parent_deferred = true; else delete i.parent_deferred;
    if (p.done) i.done = p.done; else delete i.done;
  }
  return items;
}

// A reopened task goes back next to the task it followed, as the server does; else to the top.
function place(items, item, afterKey) {
  const k = keyOf(item);
  const block = [item, ...items.filter((i) => i.parent === k)];
  for (const b of block) items.splice(items.indexOf(b), 1);
  if (afterKey) {
    const aIdx = items.findIndex((i) => keyOf(i) === afterKey || ('fp:' + i.fp) === afterKey);
    if (aIdx >= 0) {
      const top = items[aIdx].parent ? items.find((i) => keyOf(i) === items[aIdx].parent) || items[aIdx] : items[aIdx];
      const tk = keyOf(top);
      const end = items.findLastIndex((i) => i === top || i.parent === tk);
      items.splice(end + 1, 0, ...block);
      return;
    }
  }
  const at = items.findIndex((i) => !i.parent && i.section === item.section && isOpen(i));
  items.splice(at < 0 ? 0 : at, 0, ...block);
}

function moveTop(items, item) {
  const k = keyOf(item);
  const block = [item, ...items.filter((i) => i.parent === k)];
  for (const b of block) items.splice(items.indexOf(b), 1);
  const at = items.findIndex((i) => !i.parent && i.section === item.section && isOpen(i));
  items.splice(at < 0 ? 0 : at, 0, ...block);
}

function clearMeta(item) {
  return { priority: undefined, by: undefined, on: undefined, at: undefined, estimated: undefined, captured: undefined, agents: undefined, tags: undefined, mentions: undefined, prep: undefined };
}

// Enough of the server's parser to show pills before the server answers.
export function parseMeta(text) {
  const meta = {};
  const p = text.match(/^P([0-3]):\s/);
  if (p) meta.priority = Number(p[1]);
  const toIso = (d, m, y) => `${y}-${String(MONTHS.indexOf(m) + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const on = text.match(new RegExp(`\\bOn ${DATE}(?: (\\d{1,2}:\\d{2}))?`, 'i'));
  if (on) { meta.on = toIso(on[1], on[2], on[3]); if (on[4]) meta.at = on[4].padStart(5, '0'); }
  const by = text.match(new RegExp(`\\bBy ${DATE}(\\?)?`));
  if (by) { meta.by = toIso(by[1], by[2], by[3]); if (by[4]) meta.estimated = true; }
  const cap = text.match(new RegExp(`^(?:P[0-3]: )?(?:[^\\w\\s]{1,3} )?${DATE}\\.`));
  if (cap) meta.captured = toIso(cap[1], cap[2], cap[3]);
  const tags = [...text.matchAll(/(?<![\w/#&])#([A-Za-z][\w-]*)/g)].map((m) => m[1]);
  if (tags.length) meta.tags = [...new Set(tags)].sort();
  const agents = [...text.matchAll(/(?<![\w/.])@(Codex|Claude|ChatGPT)\b/g)].map((m) => m[1]);
  if (agents.length) meta.agents = [...new Set(agents)].sort();
  const mentions = [...text.matchAll(/(?<![\w/.])@([A-Za-z][\w-]*)/g)].map((m) => m[1]);
  if (mentions.length) meta.mentions = [...new Set(mentions)].sort();
  if (meta.tags?.includes('PREP')) meta.prep = true;
  return meta;
}

// Capture: add today's date after any priority, unless the text already has a date phrase (a date, On or By).
export function withCaptureDate(text, today) {
  const first = text.trimStart();
  const s = splitPrefix(first.split('\n')[0]);
  if (s.date) return first;
  return s.pri + `${fmtDate(today)}. ` + first.slice(s.pri.length);
}

// Split pasted Markdown into separate items; nested lines stay with their parent as details.
export function splitCapture(text) {
  const rows = text.replace(/\r\n/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
  const bullet = /^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX.>]\]\s+)?(.*)$/;
  const bullets = rows.filter((r) => bullet.test(r));
  if (!bullets.length) return text.trim() ? [text.trim()] : [];
  const base = Math.min(...bullets.map((r) => r.match(/^\s*/)[0].length));
  const items = [];
  let current = null;
  for (const r of rows) {
    if (!r.trim()) { current?.push(''); continue; }
    const m = r.match(bullet);
    const indent = r.match(/^\s*/)[0].length;
    if (m && indent === base) items.push(current = [m[2]]);
    else if (!current) items.push(current = [r.trim()]);
    else current.push(indent >= base ? r.slice(base) : r.trim());
  }
  return items.map((lines) => lines.join('\n').trimEnd()).filter(Boolean);
}

// Urgency of a date commitment, for pills and Today.
export function dueState(item, today) {
  if (!item.by) return null;
  const days = daysBetween(today, item.by);
  if (days < 0) return item.estimated ? 'late-est' : 'overdue';
  if (days <= 2) return item.estimated ? 'soon-est' : 'soon';
  return 'later';
}

export function relDay(iso, today) {
  const d = daysBetween(today, iso);
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d === -1) return 'yesterday';
  if (d < 0 && d > -7) return `${-d}d ago`;
  if (d > 0 && d < 7) return new Date(iso + 'T12:00:00').toLocaleDateString([], { weekday: 'short' });
  return fmtDate(iso).replace(/ \d{4}$/, (y) => (iso.slice(0, 4) === today.slice(0, 4) ? '' : y));
}

const SORTS = {
  priority: (a, b) => (a.priority ?? 1.5) - (b.priority ?? 1.5),
  due: (a, b) => (a.by || a.on || '9999').localeCompare(b.by || b.on || '9999'),
  newest: (a, b) => (b.captured || '').localeCompare(a.captured || ''),
};

// A task captured on a future date is deferred: it stays out of every list (and away from agents) until that day, when
// its capture date also starts its 10-day expiry clock. Only the Deferred state and search show it before then.
export const isDeferred = (item, today) => isOpen(item) && ((!!item.captured && item.captured > today) || (!!item.parent_deferred && !item.captured && !item.by && !item.on));

// The State filter. Open is what the lists show by default; the rest narrow it or show what left it.
export const STATES = [['open', 'Open'], ['pending', 'To do'], ['started', 'Started'], ['partial', 'Partly done'], ['overdue', 'Overdue'],
  ['deferred', 'Deferred'], ['expired', 'Expired'], ['skipped', 'Skipped'], ['completed', 'Completed']];
export function inState(item, state, today) {
  const live = isOpen(item) && !isDeferred(item, today) && !item.expired;
  if (state === 'open') return live;
  if (state === 'pending') return live && item.state === ' ';
  if (state === 'started') return live && item.state === '>';
  if (state === 'partial') return item.state === '.' && !item.skip && !isDeferred(item, today) && (item.parent_open !== false || item.section === 'done');
  if (state === 'overdue') return live && !!item.by && item.by < today && !item.estimated;
  if (state === 'deferred') return isDeferred(item, today);
  if (state === 'expired') return isOpen(item) && !!item.expired;
  if (state === 'skipped') return !!item.skip;
  if (state === 'completed') return item.state === 'x' && !item.skip;
  return true;
}

// #tag and @tag filters ('' = any), then the sort. Never reorders unless a sort is chosen.
export function filterSort(items, { tag = '', at = '', sort = 'manual' }) {
  let out = items.filter((item) => (!tag || (item.tags || []).includes(tag)) && (!at || (item.mentions || item.agents || []).includes(at)));
  if (SORTS[sort]) out = [...out].sort(SORTS[sort]);
  return out;
}

export function matches(item, words) {
  const hay = (item.text + ' ' + (item.body || '') + ' ' + (item.parent_text || '')).toLowerCase();
  return words.every((w) => hay.includes(w));
}

// Search order: whole words in the task's own line beat word starts, then parts of words, then matches only in its
// details or parent. The words together as a phrase count once more. Ties keep the file's order.
export function byRelevance(items, words) {
  const alnum = /[\p{L}\p{N}]/u;
  const rank = (text, w) => {
    let best = 0;
    for (let i = text.indexOf(w); i >= 0 && best < 3; i = text.indexOf(w, i + 1)) {
      const starts = !alnum.test(text[i - 1] ?? ''), ends = !alnum.test(text[i + w.length] ?? '');
      best = Math.max(best, starts ? (ends ? 3 : 2) : 1);
    }
    return best;
  };
  const terms = words.length > 1 ? [...words, words.join(' ')] : words;
  const score = new Map(items.map((item) => {
    const text = item.text.toLowerCase();
    return [item, terms.reduce((sum, w) => sum + rank(text, w), 0)];
  }));
  return [...items].sort((a, b) => score.get(b) - score.get(a));
}
