// Shows a text file from the home-directory mount (/~/, same origin) with line numbers and light syntax colour.
// #L20 or #L10-L20 highlights lines; click a number to link a line, Shift+click to extend to a range.
const $ = (id) => document.getElementById(id);
const MAX = 50000; // lines rendered; the rest is a click away via Raw

// One regex per language; each named group is a CSS class. Rules apply within a line.
const str = /"(?:[^"\\]|\\.)*"/.source;
const RULES = {
  json: { key: `${str}(?=\\s*:)`, str, num: /-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/.source, lit: /\b(?:true|false|null)\b/.source },
  yaml: { com: /(?:^|\s)#.*/.source, key: /^\s*(?:- )?[^\s#:'"][^:#]*?(?=:(?:\s|$))/.source, str: `${str}|'[^']*'`,
    lit: /\b(?:true|false|null|yes|no|-?\d+(?:\.\d+)?)\b/.source },
  md: { head: /^#{1,6} .*/.source, quote: /^\s*>.*/.source, list: /^\s*(?:[-*+]|\d+\.)(?= )/.source,
    code: /`[^`]+`/.source, link: /\[[^\]]*\]\([^)\s]*\)|<https?:[^>]+>/.source, em: /\*\*[^*]+\*\*|__[^_]+__/.source },
};
const LANGS = { json: 'json', jsonl: 'json', ndjson: 'json', yaml: 'yaml', yml: 'yaml', toml: 'yaml', md: 'md', markdown: 'md' };
const pattern = (rules) => new RegExp(Object.entries(rules).map(([name, rule]) => `(?<${name}>${rule})`).join('|'), 'g');

function paint(parent, text, regex) {
  let at = 0;
  for (const match of regex ? text.matchAll(regex) : []) {
    if (!match[0]) continue;
    parent.append(text.slice(at, match.index));
    const span = document.createElement('span');
    span.className = Object.keys(match.groups).find((name) => match.groups[name] !== undefined);
    span.textContent = match[0];
    parent.append(span);
    at = match.index + match[0].length;
  }
  parent.append(text.slice(at));
}

function render(text, lang) {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const regexes = Object.fromEntries(Object.entries(RULES).map(([name, rules]) => [name, pattern(rules)]));
  let mode = lang; // Markdown switches to YAML for front matter and to plain text inside code fences
  const rows = lines.slice(0, MAX).map((line, i) => {
    const row = document.createElement('div');
    row.className = 'line';
    row.id = `L${i + 1}`;
    const number = document.createElement('a');
    number.href = `#L${i + 1}`;
    number.textContent = i + 1;
    const body = document.createElement('span');
    if (lang === 'md' && (i === 0 ? line === '---' : mode === 'yaml' && line === '---')) {
      mode = mode === 'yaml' ? 'md' : 'yaml';
      body.className = 'fence';
      body.textContent = line;
    } else if (lang === 'md' && mode !== 'yaml' && /^\s*(```|~~~)/.test(line)) {
      mode = mode === 'fence' ? 'md' : 'fence';
      body.className = 'fence';
      body.textContent = line;
    } else if (mode === 'fence') {
      body.className = 'code';
      body.textContent = line;
    } else {
      paint(body, line, regexes[mode]);
    }
    row.append(number, body);
    return row;
  });
  $('code').replaceChildren(...rows);
  $('code').hidden = false;
  $('status').textContent = lines.length > MAX ? `Showing the first ${MAX} of ${lines.length} lines.` : '';
}

let anchor; // the first line of a Shift+click range
function highlight(scroll = true) {
  for (const row of document.querySelectorAll('.line.hit')) row.classList.remove('hit');
  const match = /^#L(\d+)(?:-L?(\d+))?$/.exec(location.hash);
  if (!match) return;
  const [from, to] = [+match[1], +(match[2] ?? match[1])].sort((a, b) => a - b);
  anchor = from;
  for (let n = from; n <= to; n++) $(`L${n}`)?.classList.add('hit');
  if (scroll) $(`L${from}`)?.scrollIntoView({ block: from === to ? 'center' : 'start' });
}

async function start() {
  const path = new URLSearchParams(location.search).get('f') ?? '';
  const url = new URL(path, location.origin);
  // Only files from the home-directory mount on this origin.
  if (url.origin !== location.origin || !url.pathname.startsWith('/~/') || url.search) {
    $('status').textContent = 'This viewer opens files under /~/ only.';
    return;
  }
  const name = decodeURIComponent(url.pathname.split('/').pop());
  document.title = $('name').textContent = name;
  $('name').title = decodeURIComponent(url.pathname);
  $('raw').href = url.pathname;
  const response = await fetch(url.pathname, { credentials: 'same-origin' });
  if (!response.ok) {
    $('status').textContent = `Couldn’t open ${name}: ${response.status} ${response.statusText}`;
    return;
  }
  render(await response.text(), LANGS[name.split('.').pop().toLowerCase()]);
  highlight();
}

$('code').addEventListener('click', (event) => {
  const number = event.target.closest('.line > a');
  if (!number || !event.shiftKey || !anchor) return;
  event.preventDefault();
  const line = +number.textContent;
  history.replaceState(null, '', line === anchor ? `#L${line}` : `#L${Math.min(anchor, line)}-L${Math.max(anchor, line)}`);
  const keep = anchor;
  highlight(false);
  anchor = keep;
});
addEventListener('hashchange', () => highlight(false)); // a clicked line number is already in view
const showTheme = (theme) => { $('theme').title = $('theme').ariaLabel = `Theme: ${window.theme.names[theme]} (change)`; };
showTheme(window.theme.get());
$('theme').onclick = () => showTheme(window.theme.next());
start().catch((error) => { $('status').textContent = `Couldn’t open the file: ${error.message}`; });
