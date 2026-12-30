// @ts-check
const $ = (id) => document.getElementById(id);
const HOSTS = { plutonium: 'Plutonium', graphene: 'Graphene' };
const ACTIVE = ['queued', 'running'];
const STATUS = { queued: 'Waiting', running: 'Running', done: 'Done', failed: 'Failed', interrupted: 'Cut short', cancelled: 'Cancelled',
  new: 'New', saved: 'Audio saved', transcribed: 'Transcribed', unreadable: 'Can’t read' };
/** Registry entries with their own place on the page, or that make no sense here. */
const PLACED = new Set(['phone-transcribe']);

let state = { hosts: {}, commands: [], jobs: [] };
let recordings = { items: [] };
let hash = new URLSearchParams(location.hash.slice(1));
let timer = 0;

/** An element. Strings become text nodes, so nothing from the phone or a log is ever parsed as HTML. */
function h(tag, props = {}, ...children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on')) element.addEventListener(key.slice(2), value);
    else element.setAttribute(key, value === true ? '' : value);
  }
  element.append(...children.flat().filter((child) => child != null && child !== false));
  return element;
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(`/flows/api/${path}`, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch { throw new Error('Can’t reach Plutonium. Is Tailscale on?'); }
  const answer = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(answer.error || `The server answered ${response.status}`);
  return answer;
}
function say(text, problem = false) {
  $('status').textContent = text;
  $('status').className = problem ? 'problem' : '';
}

const host = () => (hash.get('host') in HOSTS ? hash.get('host') : 'plutonium');
function go(patch) {
  for (const [key, value] of Object.entries(patch)) value ? hash.set(key, value) : hash.delete(key);
  history.replaceState(null, '', `#${hash}`);
}

const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const day = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
function when(t) {
  const start = new Date().setHours(0, 0, 0, 0);
  return `${t >= start ? 'Today' : t >= start - 864e5 ? 'Yesterday' : day.format(t)} ${time.format(t)}`;
}
const length = (secs) => (secs < 60 ? `${Math.round(secs)} s` : secs < 3600 ? `${Math.round(secs / 60)} min` : `${Math.floor(secs / 3600)} h ${Math.round(secs % 3600 / 60)} min`);
const mark = (status) => h('span', { class: `mark ${status}` }, STATUS[status] ?? status);

// ---------------------------------------------------------------- machines

function showHosts() {
  for (const [name, { online, seen }] of Object.entries(state.hosts)) {
    const missing = seen ? `Last seen ${when(seen).toLowerCase()}. Jobs wait` : 'Not connected. Jobs wait';
    $(`host-${name}`).textContent = online ? 'Ready' : missing;
  }
  document.querySelector(`#hosts input[value="${host()}"]`).checked = true;
}
$('hosts').addEventListener('change', ({ target }) => { go({ host: target.value === 'plutonium' ? '' : target.value }); render(); });

/** Start a job, then show it under Recent. */
async function run(flow, args, title = '') {
  say('Starting…');
  const job = await api('run', { flow, args, title, host: host() });
  go({ job: job.id });
  await refresh();
  say(job.status === 'queued' && !state.hosts[job.host]?.online ? `Waiting for ${HOSTS[job.host]}` : 'Started');
  document.querySelector(`[data-job="${job.id}"]`)?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
/** Wrap a click or submit: disabled while it works, and its error shown at the top. */
const attempt = (action) => async (event) => {
  event.preventDefault();
  const button = event.submitter ?? event.currentTarget;
  button.disabled = true;
  try { await action(event); } catch (error) { say(error.message, true); } finally { button.disabled = false; }
};

// ---------------------------------------------------------------- recordings on the phone

function recordingRow(row) {
  const title = h('input', { name: 'title', required: true, maxlength: 120, autocomplete: 'off', enterkeyhint: 'go', placeholder: 'Weekly catch-up' });
  const people = h('input', { name: 'people', maxlength: 1000, autocomplete: 'off', placeholder: 'Names and context' });
  const name = row.path.split('/').pop();
  const label = `${when(Date.parse(row.start))}`;
  const form = h('form', { class: 'inside', onsubmit: attempt(async () => {
    const args = [row.path, `--title=${title.value.trim()}`];
    if (people.value.trim()) args.push(`--prompt=${people.value.trim()}`);
    await run('phone-transcribe', args, title.value.trim());
  }) },
  h('label', {}, 'Title', title), h('label', {}, 'Who’s speaking (optional)', people),
  h('div', { class: 'actions' }, h('button', { class: 'main' }, 'Transcribe')));
  let asked = false;
  const resume = h('div', { class: 'inside' }, h('small', {}, row.audio?.split(/[\\/]/).pop()),
    row.status === 'saved' && h('div', { class: 'actions' }, h('button', { type: 'button', class: 'main', onclick: attempt(() => run('phone-transcribe', [row.path], row.audio.split(/[\\/]/).pop())) }, 'Finish transcribing')));
  return h('details', { 'data-key': row.path, name: 'recording', ontoggle: async ({ currentTarget }) => {
    if (!currentTarget.open || asked || row.status !== 'new') return;
    asked = true;
    title.placeholder = 'Checking your calendar…';
    const found = await api(`suggest?path=${encodeURIComponent(row.path)}`).catch(() => ({}));
    title.placeholder = 'Weekly catch-up';
    if (found.title && !title.value) { title.value = found.title; title.select(); }
  } },
  h('summary', {}, h('span', { class: 'what' }, h('strong', {}, `${label} · ${length(row.seconds)}`),
    h('small', {}, /screen/i.test(name) ? 'Screen recording' : name)), mark(row.status)),
  row.status === 'new' ? form : row.status === 'unreadable' ? h('p', { class: 'inside' }, 'It may still be recording. Stop it, then check the phone again.') : resume);
}
function showRecordings(problem = '') {
  const open = document.querySelector('#recordings details[open]')?.dataset.key;
  if (open && document.activeElement?.closest('#recordings form')) return; // Don't rebuild a form while someone is typing in it
  const rows = recordings.items.map(recordingRow);
  $('recordings').replaceChildren(h('div', { class: 'rows' }, problem && h('p', { class: 'empty' }, problem),
    rows.length || problem ? rows : h('p', { class: 'empty' }, recordings.at ? 'No recordings on the phone.' : 'Reading the phone…')));
}
async function loadRecordings(again = false) {
  $('refresh').disabled = true;
  $('refresh').classList.add('busy');
  let problem = '';
  try { recordings = await api(`recordings${again ? '?refresh' : ''}`); } catch (error) { problem = error.message; }
  $('refresh').disabled = false;
  $('refresh').classList.remove('busy');
  showRecordings(problem);
}
$('refresh').onclick = () => loadRecordings(true);

// ---------------------------------------------------------------- commands

const askFirst = { meet: 'Choose one', audio: 'Choose one' };
const commandButton = (row) => h('button', { type: 'button', class: 'command', onclick: attempt(() => (row.inputs.length ? pick(row) : run(row.id, []))) },
  h('span', {}, row.label), row.inputs.length > 0 && h('small', {}, row.inputs.map((input) => askFirst[input] ?? input).join(', ')));

/** Ask for a command's inputs in a dialog: a list for those with choices, a text box for the rest. */
async function pick(row) {
  const form = $('picker-form');
  const cancel = h('button', { type: 'button', onclick: () => $('picker').close() }, 'Cancel');
  const title = h('h2', { id: 'picker-title' }, row.label);
  form.replaceChildren(title, h('p', { class: 'busy' }, row.inputs.includes('meet') ? 'Looking through your calendars. This takes about 30 seconds…' : 'Loading…'), h('div', { class: 'actions' }, cancel));
  $('picker').showModal();
  let groups;
  try { groups = await api(`choices?id=${encodeURIComponent(row.id)}`); } catch (error) {
    return form.replaceChildren(title, h('p', {}, error.message), h('div', { class: 'actions' }, cancel));
  }
  if (!$('picker').open) return;
  const fields = groups.map(({ input, choices }, index) => (choices.length
    ? h('div', { class: 'rows' }, choices.map((choice, i) => h('label', {}, h('input', { type: 'radio', name: `${index}`, value: `${i}`, required: true }), choice.label)))
    : input in askFirst ? h('p', {}, 'Nothing is waiting to be transcribed.') : h('label', {}, input, h('input', { name: `${index}`, required: true, autocomplete: 'off' }))));
  const empty = groups.some(({ input, choices }) => input in askFirst && !choices.length);
  form.replaceChildren(title, ...fields, h('div', { class: 'actions' }, cancel, !empty && h('button', { class: 'main' }, 'Run')));
  form.onsubmit = attempt(async () => {
    const values = new FormData(form);
    const picked = groups.map(({ choices }, index) => (choices.length ? choices[Number(values.get(`${index}`))] : { label: String(values.get(`${index}`)), args: [String(values.get(`${index}`))] }));
    $('picker').close();
    await run(row.id, picked.flatMap(({ args }) => args), picked.map(({ label }) => label).join(', '));
  });
}
function showCommands() {
  const rows = state.commands.filter((row) => row.hosts.includes(host()) && !PLACED.has(row.id));
  const both = rows.filter((row) => row.hosts.length > 1);
  const only = rows.filter((row) => row.hosts.length === 1);
  const open = document.querySelector('.only')?.open;
  $('commands').replaceChildren(h('div', { class: 'rows' }, both.map(commandButton)),
    only.length ? h('details', { class: 'only', open }, h('summary', {}, `▸ ${only.length} more, only on ${HOSTS[host()]}`), h('div', { class: 'rows' }, only.map(commandButton))) : '');
}

// ---------------------------------------------------------------- jobs

const logs = new Map();
function jobRow(job) {
  const ran = job.started && ((job.ended ?? state.now) - job.started) / 1000;
  const log = h('pre', { tabindex: 0, 'aria-label': 'Log' }, logs.get(job.id) ?? 'Loading…');
  return h('details', { 'data-job': job.id, open: hash.get('job') === job.id, ontoggle: ({ currentTarget }) => {
    if (currentTarget.open) { go({ job: job.id }); void loadLog(job.id); } else if (hash.get('job') === job.id) go({ job: '' });
  } },
  h('summary', {}, h('span', { class: 'what' }, h('strong', {}, job.title || job.label),
    h('small', {}, [job.title && job.label, HOSTS[job.host], when(job.created), ran != null && ran !== 0 && length(ran)].filter(Boolean).join(' · '))), mark(job.status)),
  h('div', { class: 'inside' }, job.status === 'queued' ? h('p', {}, `Runs when ${HOSTS[job.host]} is next online.`) : log,
    job.status === 'queued' && h('div', { class: 'actions' }, h('button', { type: 'button', onclick: attempt(async () => { await api('cancel', { id: job.id }); await refresh(); }) }, 'Cancel'))));
}
function showJobs() {
  $('jobs').replaceChildren(h('div', { class: 'rows' }, state.jobs.length ? state.jobs.map(jobRow) : h('p', { class: 'empty' }, 'Nothing has run yet.')));
}
async function loadLog(id) {
  const answer = await api(`job?id=${id}`).catch((error) => ({ log: error.message }));
  logs.set(id, answer.log || 'No output yet.');
  const pre = document.querySelector(`[data-job="${id}"] pre`);
  if (!pre) return;
  const following = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  pre.textContent = logs.get(id);
  if (following) pre.scrollTop = pre.scrollHeight;
}

// ---------------------------------------------------------------- refresh

function render() { showHosts(); showCommands(); showJobs(); }
async function refresh() {
  clearTimeout(timer);
  const before = new Map(state.jobs.map((job) => [job.id, job.status]));
  try {
    const next = await api('state');
    const changed = JSON.stringify([next.jobs, next.hosts, next.commands]) !== JSON.stringify([state.jobs, state.hosts, state.commands]);
    state = next;
    if (changed) render();
    if ($('status').classList.contains('problem') || $('status').textContent === 'Opening…') say('');
    const ended = state.jobs.find((job) => ACTIVE.includes(before.get(job.id)) && !ACTIVE.includes(job.status));
    if (ended) {
      say(`${STATUS[ended.status]}: ${ended.title || ended.label}`, ended.status !== 'done' && ended.status !== 'cancelled');
      void loadLog(ended.id);
      if (ended.flow === 'phone-transcribe') void loadRecordings(true);
    }
    const open = state.jobs.find((job) => job.id === hash.get('job'));
    if (open?.status === 'running') void loadLog(open.id);
  } catch (error) { say(error.message, true); }
  // Ask often only while something is running and the page is in view.
  if (!document.hidden) timer = setTimeout(refresh, state.jobs.some((job) => ACTIVE.includes(job.status)) ? 3000 : 30_000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
addEventListener('hashchange', () => { hash = new URLSearchParams(location.hash.slice(1)); render(); });
addEventListener('keydown', (event) => {
  if (event.key.toLowerCase() === 'r' && !event.ctrlKey && !event.metaKey && !event.altKey && !/** @type {Element} */ (event.target).closest('input, dialog') && !$('refresh').disabled) void loadRecordings(true);
});
const showTheme = (theme) => { $('theme').title = $('theme').ariaLabel = `Theme: ${window.theme.names[theme]} (change)`; };
showTheme(window.theme.get());
$('theme').onclick = () => showTheme(window.theme.next());

showRecordings();
await refresh();
if (hash.get('job')) void loadLog(hash.get('job'));
void loadRecordings();
