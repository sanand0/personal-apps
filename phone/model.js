// @ts-check
// Phone: what the data means. Pure functions, so tests/phone-model.test.js can run them without a browser.

export const DAY = 86400e3;
const HOUR = 3600e3;

/** Names for the apps that show up most. Others fall back to a readable part of the package name. */
const APPS = {
  'com.whatsapp': 'WhatsApp', 'com.whatsapp.w4b': 'WhatsApp Business', 'com.openai.chatgpt': 'ChatGPT', 'com.anthropic.claude': 'Claude',
  'com.microsoft.emmx': 'Edge', 'com.microsoft.teams': 'Teams', 'com.twitter.android': 'X', 'com.linkedin.android': 'LinkedIn',
  'com.google.android.apps.messaging': 'Messages', 'com.google.android.dialer': 'Phone', 'com.google.android.gm': 'Gmail',
  'com.google.android.apps.dynamite': 'Google Chat', 'com.google.android.apps.tachyon': 'Meet', 'com.google.android.calendar': 'Calendar',
  'com.google.android.apps.tasks': 'Tasks', 'com.google.android.apps.maps': 'Maps', 'com.google.android.apps.walletnfcrel': 'Wallet',
  'com.google.android.apps.nbu.paisa.user': 'Google Pay', 'net.one97.paytm': 'Paytm', 'com.google.android.googlequicksearchbox': 'Google',
  'com.google.android.youtube': 'YouTube', 'com.google.android.apps.bard': 'Gemini', 'com.google.android.apps.chromecast.app': 'Google Home',
  'com.google.android.apps.nbu.files': 'Files by Google', 'com.google.android.apps.authenticator2': 'Authenticator', 'com.google.android.gms': 'Google Play services',
  'com.google.android.contacts': 'Contacts', 'com.google.android.documentsui': 'Files picker', 'com.google.android.permissioncontroller': 'Permissions',
  'com.google.android.packageinstaller': 'App installer', 'com.android.intentresolver': 'Share sheet', 'com.android.vending': 'Play Store',
  'org.telegram.messenger': 'Telegram', 'com.discord': 'Discord', 'com.android.deskclock': 'Clock', 'com.android.settings': 'Settings',
  'com.android.soundrecorder': 'Recorder', 'com.miui.screenrecorder': 'Screen recorder', 'com.miui.gallery': 'Gallery', 'com.xiaomi.scanner': 'Scanner',
  'com.miui.securitycenter': 'Security', 'com.dropbox.android': 'Dropbox', 'com.github.android': 'GitHub', 'com.rapido.passenger': 'Rapido',
  'com.grabtaxi.passenger': 'Grab', 'com.fairprice.mcomapp': 'FairPrice', 'com.singtel.hiaccount': 'Singtel hi!', 'com.myairtelapp': 'Airtel',
  'cn.fitdays.fitdays': 'Fitdays', 'de.danoeh.antennapod': 'AntennaPod', 'org.readera': 'ReadEra', 'sh.haven.app': 'Haven', 'com.termux': 'Termux',
  'com.tailscale.ipn': 'Tailscale', 'com.twig.app': 'Twig', 'sg.com.transitlink': 'TransitLink', 'org.fdroid.fdroid': 'F-Droid',
  'app.getmoshi.android': 'Moshi', 'com.t3tools.t3code': 'T3 Code', 'me.zhanghai.android.files': 'Material Files', 'android': 'Android system',
};
const VAGUE = new Set(['com', 'org', 'net', 'app', 'android', 'apps', 'google', 'miui', 'xiaomi', 'mobile', 'client', 'sg']);
export const appName = (id) => {
  if (APPS[id]) return APPS[id];
  const word = id.split('.').filter((part) => !VAGUE.has(part)).pop() ?? id;
  return word[0].toUpperCase() + word.slice(1);
};

/** [icon in icons.svg, tile colour]. Others show their first letter. */
const LOGOS = {
  'com.whatsapp': ['b-whatsapp', '#1fa855'], 'com.whatsapp.w4b': ['b-whatsapp', '#128c7e'], 'com.openai.chatgpt': ['b-openai', '#0f8a6c'],
  'com.anthropic.claude': ['b-claude', '#c4623f'], 'com.microsoft.emmx': ['b-microsoftedge', '#0f6cbd'], 'com.microsoft.teams': ['b-microsoftteams', '#5b5fc7'],
  'com.twitter.android': ['b-x', '#1c1c1e'], 'com.linkedin.android': ['b-linkedin', '#0a66c2'], 'com.google.android.apps.messaging': ['b-googlemessages', '#1a73e8'],
  'com.google.android.dialer': ['phone', '#1a73e8'], 'com.google.android.gm': ['b-gmail', '#d93025'], 'com.google.android.apps.dynamite': ['b-googlechat', '#00897b'],
  'com.google.android.apps.tachyon': ['b-googlemeet', '#00897b'], 'com.google.android.calendar': ['b-googlecalendar', '#3f74d6'], 'com.google.android.apps.tasks': ['b-googletasks', '#2f6fd6'],
  'com.google.android.apps.maps': ['b-googlemaps', '#2b8a47'], 'com.google.android.apps.walletnfcrel': ['wallet', '#3c6fd1'], 'com.google.android.apps.nbu.paisa.user': ['b-googlepay', '#4a5568'],
  'net.one97.paytm': ['b-paytm', '#0b6fb8'], 'com.google.android.googlequicksearchbox': ['b-google', '#4a6fd0'], 'com.google.android.youtube': ['b-youtube', '#d32020'],
  'com.google.android.apps.bard': ['b-googlegemini', '#5868d8'], 'com.google.android.apps.chromecast.app': ['b-googlehome', '#4a6fd0'], 'com.android.vending': ['b-googleplay', '#2b8a47'],
  'com.google.android.apps.authenticator2': ['b-googleauthenticator', '#4a6fd0'], 'org.telegram.messenger': ['b-telegram', '#1c86c4'], 'com.discord': ['b-discord', '#5865f2'],
  'com.android.deskclock': ['alarm-clock', '#5b4fc4'], 'com.android.settings': ['settings', '#6b7280'], 'com.android.soundrecorder': ['mic', '#c43d43'], 'com.miui.screenrecorder': ['video', '#c43d43'],
  'com.miui.gallery': ['image', '#a34fb0'], 'com.dropbox.android': ['b-dropbox', '#0061fe'], 'com.github.android': ['b-github', '#24292f'], 'com.grabtaxi.passenger': ['b-grab', '#00873c'],
  'com.myairtelapp': ['b-airtel', '#d1001f'], 'com.singtel.hiaccount': ['smartphone', '#d1001f'], 'de.danoeh.antennapod': ['b-antennapod', '#3f51c9'], 'org.readera': ['book-open', '#8a5a2b'],
  'com.tailscale.ipn': ['b-tailscale', '#3b3b3f'], 'org.fdroid.fdroid': ['b-fdroid', '#1565b8'], 'android': ['b-android', '#4b7a3f'],
};
export const appLogo = (id) => LOGOS[id] ?? (/^com\.(xiaomi|miui)\b/.test(id) ? ['b-xiaomi', '#6b7280'] : null);
/** A steady hue for a name, so a person or app keeps its colour everywhere. */
export const hue = (name) => [...name].reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);
/** Up to two letters for a face: "Book Club: Asha" → BC; a bare number has none. */
export const initials = (name) => (name.match(/[\p{L}]+/gu) ?? []).slice(0, 2).map((word) => [...word][0].toUpperCase()).join('');

/** Apps where a notification usually means a person wrote or called. */
const PEOPLE = new Set(['com.whatsapp', 'com.whatsapp.w4b', 'com.google.android.apps.messaging', 'com.google.android.dialer', 'com.google.android.gm',
  'com.google.android.apps.dynamite', 'com.google.android.apps.tachyon', 'org.telegram.messenger', 'com.discord', 'com.microsoft.teams', 'com.linkedin.android']);
const SYSTEM = /^(android$|com\.(miui|xiaomi|termux|tailscale|android)\b)/;
const HIDDEN = 'Sensitive notification content hidden'; // Android's words for a one-time code it won't share

/** Indian businesses text from IDs like AD-ICICIT-S. Short codes and names aren't people either. */
export const isPerson = (sender) => /^\+?[\d\s-]{8,}$/.test(sender ?? '');

/** Split notifications: people first, then apps, then system ones. Drops empty group headers and count-only summaries,
 *  and folds repeats into the latest one with `times`. */
export function sortNotifications(list) {
  const out = { people: [], apps: [], system: [] };
  const seen = new Map();
  for (const n of [...list].sort((a, b) => b.t - a.t)) {
    if (!n.title && !n.text) continue;
    const key = JSON.stringify([n.app, n.title, n.text]);
    if (seen.has(key)) { seen.get(key).times++; continue; }
    if (n.app === 'com.whatsapp' && /^\d+ messages? from \d+ chats?$/.test(n.text)) continue;
    const shown = { ...n, times: 1 };
    seen.set(key, shown);
    if (n.text === HIDDEN) Object.assign(shown, { title: n.title || 'Hidden by Android', text: 'Probably a one-time code. Android hides these from other apps.' });
    // A code is worth seeing; a bank or courier SMS is not a person waiting.
    const texted = /whatsapp login/i.test(n.title) ? false : n.app !== 'com.google.android.apps.messaging' || isPerson(n.title) || (/[a-z] /i.test(n.title) && !/^[A-Z]{2}-/.test(n.title));
    out[PEOPLE.has(n.app) && texted ? 'people' : SYSTEM.test(n.app) && n.app !== 'com.android.soundrecorder' ? 'system' : 'apps'].push(shown);
  }
  return out;
}

/** The last 10 digits, so +91 98… and 98… are one number. */
export const phoneKey = (number) => {
  const only = (number ?? '').replace(/\D/g, '');
  return only.length >= 8 ? only.slice(-10) : (number ?? '');
};

/** Numbers that rang in the last `days` with no conversation since: people in your contacts first, then the latest. */
export function unreturned(calls, now, days = 7) {
  const found = new Map();
  const done = new Set();
  for (const c of [...calls].sort((a, b) => b.t - a.t)) {
    const key = phoneKey(c.number);
    if (now - c.t > days * DAY) break;
    if (c.kind === 'out' || c.kind === 'in') done.add(key);
    if (c.kind !== 'missed' || c.spam || !key || (done.has(key) && !found.has(key))) continue;
    // Calls missed before the last conversation don't add to the count.
    if (found.has(key)) { if (!done.has(key)) found.get(key).times++; } else found.set(key, { ...c, times: 1 });
  }
  return [...found.values()].sort((a, b) => Number(!!b.name) - Number(!!a.name) || b.t - a.t);
}

/** A one-time code in a message, if it says it is one. */
export function code(text) {
  if (!/\b(otp|code|passcode|password|pin|verif\w*|one[- ]time)\b/i.test(text ?? '')) return '';
  // Skip numbers that are amounts, dates or account endings.
  // 1950 or 2027 is more likely a year or helpline, unless the text calls it the code.
  const year = text.match(/\b(?:19|20)\d\d\b(?= is\b)|(?<=\b(?:otp|code|pin|password)\W{1,4}(?:is )?)(?:19|20)\d\d\b/i)?.[0];
  return year ?? text.match(/(?<![\d.,/:-]|(?:Rs|INR|SGD|S?\$|₹|XX)\.? ?)\b((?!(?:19|20)\d\d\b)\d{4,8})\b(?![\d/:-]|[.,]\d)/i)?.[1] ?? '';
}

export const isMoney = (text) => /(\b(debited|credited|spent|paid|payment|refund|withdrawn|charged|transfer(red)?)\b)/i.test(text)
  && /(₹|\b(Rs|INR|SGD|USD)\b|S?\$)\.? ?\d|\d ?(INR|SGD|USD)\b/i.test(text);

/** The first amount in a message and which way it went: {text: '₹455', way: 'out'}. `way` is '' for bills, failures and anything unclear. */
export function amount(text) {
  const found = text.match(/(₹|\bRs\.?|\bINR|\bSGD|\bUSD|US\$|S\$|\$) ?(\d[\d,]*(?:\.\d+)?)/i);
  if (!found) return null;
  const sign = { '₹': '₹', RS: '₹', INR: '₹', SGD: 'S$', S$: 'S$', USD: 'US$', US$: 'US$', $: '$' }[found[1].toUpperCase().replace('.', '')];
  const value = Number(found[2].replaceAll(',', ''));
  const digits = value % 1 ? 2 : 0;
  // A biller "received" what you paid: only a bank's words say which way it went.
  const verb = /unsuccess|fail|declin|\bdue\b|will be|request/i.test(text) ? '' : text.match(/\b(debited|spent|withdrawn|charged|credited|refunded|deposited)\b|\bwith .*\bcard\b/i)?.[0].toLowerCase() ?? '';
  return { text: sign + value.toLocaleString(sign === '₹' ? 'en-IN' : 'en-SG', { minimumFractionDigits: digits, maximumFractionDigits: digits }),
    way: !verb ? '' : /^(credited|refunded|deposited)/.test(verb) ? 'in' : 'out' };
}
/** What an SMS is for: code, money, parcel or text. */
export const smsKind = (text) => code(text) ? 'code' : isMoney(text) ? 'money' : /\b(parcel|courier|shipment|out for delivery|delivered|delivering)\b/i.test(text) ? 'parcel' : 'text';

const EXTENSIONS = {
  photos: /\.(jpe?g|png|webp|heic|heif|gif|dng)$/i, videos: /\.(mp4|mov|mkv|webm|3gp)$/i,
  audio: /\.(m4a|mp3|opus|ogg|aac|wav|amr|flac)$/i,
};
/** [path, bytes, ms, note] → the row the page shows. */
export function fileRow([path, size, t, note = '']) {
  const name = path.split('/').pop();
  const whatsapp = path.includes('com.whatsapp/');
  const kind = Object.keys(EXTENSIONS).find((k) => EXTENSIONS[k].test(name)) ?? 'documents';
  const folder = whatsapp ? path.split('/Media/')[1].split('/').slice(0, -1).join(' / ') : path.split('/').slice(0, -1).join(' / ');
  return { path, name, size, t, note, kind, whatsapp, folder };
}

/** Where a file came from, in everyday words. */
export function fileSource(f) {
  if (f.whatsapp) return `WhatsApp ${f.kind === 'audio' ? 'audio' : f.kind}`;
  if (/^DCIM \/ (Camera|OpenCamera)/.test(f.folder)) return 'Camera';
  if (/Screenshots/.test(f.folder)) return 'Screenshots';
  if (/ScreenRecorder/.test(f.folder)) return 'Screen recordings';
  if (/^Recordings/.test(f.folder)) return 'Voice recordings';
  return f.folder === 'Download' ? 'Downloads' : f.folder.split(' / ').pop();
}

/** Everything as one list, newest first. Each item: {id, t, type, kind, who, app, text, number, waiting, …}.
 *  `waiting`: still on the phone's notification shade, or a missed call with no conversation since. */
export function timeline({ notifications = [], calls = [], sms = [], files = [] }, now) {
  const { people, apps, system } = sortNotifications(notifications);
  const items = [];
  const texts = sms.map((m) => ({ id: `s${m.t}${m.from}`, t: m.t, type: 'sms', kind: smsKind(m.text), person: isPerson(m.from) || !!m.name,
    who: m.name || m.from, number: m.from, text: m.text, out: m.out, waiting: false, money: isMoney(m.text) && amount(m.text), code: code(m.text) }));
  for (const [type, list] of [['people', people], ['apps', apps], ['system', system]]) {
    for (const n of list) {
      if (n.app === 'com.google.android.apps.messaging') { // the SMS itself says more, including codes Android hides here
        const text = texts.find((s) => Math.abs(s.t - n.t) < 90e3 && (n.title === 'Hidden by Android' || s.who === n.title || phoneKey(s.number) === phoneKey(n.title)));
        if (text) { text.waiting = true; continue; }
      }
      if (n.app === 'com.google.android.dialer' && calls.some((c) => Math.abs(c.t - n.t) < 120e3)) continue;
      const money = isMoney(n.text) || /wallet|paisa|paytm/.test(n.app) ? amount(n.text) : null;
      items.push({ id: `n${n.key || n.app + n.t}${n.title}`, t: n.t, type, kind: money ? 'money' : 'note', who: n.title || appName(n.app), app: n.app, text: n.text, times: n.times,
        waiting: type === 'people', money, code: code(n.text) });
    }
  }
  items.push(...texts);
  const open = new Set(unreturned(calls, now).map((c) => `${c.t}${c.number}`));
  for (const c of calls) items.push({ id: `c${c.t}${c.number}`, t: c.t, type: 'calls', kind: c.kind, who: c.name || c.number || 'Private number', number: c.number, named: !!c.name,
    secs: c.secs, spam: c.spam, times: 1, waiting: open.has(`${c.t}${c.number}`) });
  for (const f of files) if (!f.path.startsWith('Documents/PhoneSync/')) items.push({ id: `f${f.path}`, t: f.t, type: 'files', kind: f.kind, who: fileSource(f), files: [f], text: f.note });
  return items.filter((i) => i.t).sort((a, b) => b.t - a.t);
}

/** Fold neighbours that say the same thing: one number ringing again, or a burst of files from one place in a day. */
export function fold(items) {
  const out = [];
  for (const item of items) {
    const last = out.at(-1);
    if (last?.type === item.type && last.who === item.who && dayStart(last.t) === dayStart(item.t)) {
      if (item.type === 'files') { last.files.push(...item.files); continue; }
      if (item.type === 'calls' && last.kind === item.kind) { last.times += item.times; last.waiting ||= item.waiting; continue; }
    }
    out.push({ ...item, files: item.files && [...item.files] });
  }
  return out;
}

const TYPES = [
  ['People', (i) => i.type === 'people' || (i.type === 'sms' && i.person)], ['Missed calls', (i) => i.type === 'calls' && i.kind === 'missed' && !i.spam],
  ['One-time codes', (i) => i.kind === 'code'], ['Money', (i) => i.kind === 'money'], ['Parcels', (i) => i.kind === 'parcel'], ['Files', (i) => i.type === 'files'],
  ['Apps', (i) => i.type === 'apps'], ['Other SMS', (i) => i.type === 'sms'], ['Other calls', (i) => i.type === 'calls'], ['System', () => true],
];
/** [{title, items}] by day, type or person. `sort`: new, old, or name (groups A–Z; days stay in date order). */
export function arrange(items, by, sort, dayTitle) {
  const groups = new Map();
  for (const item of sort === 'old' ? [...items].reverse() : items) {
    const key = by === 'type' ? TYPES.find(([, test]) => test(item))[0] : by === 'person' ? item.who.split(/[:(] ?/)[0].trim() || item.who : dayTitle(item.t);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const out = [...groups].map(([title, list]) => ({ title, items: fold(list) }));
  if (sort === 'name' && by !== 'time') return out.sort((a, b) => /^\W*\d/.test(a.title) - /^\W*\d/.test(b.title) || a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }));
  return by === 'type' ? out.sort((a, b) => TYPES.findIndex(([name]) => name === a.title) - TYPES.findIndex(([name]) => name === b.title)) : out;
}

/** Compare files or folders ({name, size, t}). */
export const fileOrder = (sort, down) => (a, b) => (down ? -1 : 1) *
  (sort === 'name' ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : sort === 'size' ? a.size - b.size : a.t - b.t);

/** Folders → {name, path, folders: [], files: [], count, size, t}, with WhatsApp's media lifted to the top. */
export function tree(files, order) {
  const root = { name: '', path: '', folders: new Map(), files: [], count: 0, size: 0, t: 0 };
  for (const f of files) {
    const parts = (f.whatsapp ? `WhatsApp/${f.path.split('/Media/')[1]}` : f.path).split('/').slice(0, -1);
    let node = root;
    const add = () => { node.count++; node.size += f.size; node.t = Math.max(node.t, f.t); };
    add();
    for (const name of parts) {
      if (!node.folders.has(name)) node.folders.set(name, { name, path: node.path ? `${node.path}/${name}` : name, folders: new Map(), files: [], count: 0, size: 0, t: 0 });
      node = node.folders.get(name);
      add();
    }
    node.files.push(f);
  }
  const settle = (node) => ({ ...node, folders: [...node.folders.values()].map(settle).sort(order), files: node.files.sort(order) });
  return settle(root);
}

export const matches = (query, ...texts) => {
  const text = texts.join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).every((word) => text.includes(word));
};

/** Hours left at the pace since the first check in `drain` ([time, charge]), or null with under an hour to go on. */
export function batteryHours(drain) {
  if (!drain?.length) return null;
  const [start, end] = [drain[0], drain.at(-1)];
  const hours = (end[0] - start[0]) / HOUR;
  const used = start[1] - end[1];
  return hours >= 1 && used > 0 ? end[1] / (used / hours) : null;
}

const RESYNC = 'adb connect 100.120.219.30:5555 && ~/code/scripts/phonesync --serial 100.120.219.30:5555';
/** The date inside an export's name (ReadEra_2026-11-24_15.01.bak): a sync can succeed while re-reading an old export. */
const exportTime = (source) => {
  const day = source?.export?.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  return day ? Date.parse(day) : null;
};

/** What is current, what is late, and what to do. `at` is how recent the data is, not when a sync last ran. */
export function syncChecks({ live, sync, messages }, now) {
  const at = (...names) => {
    const times = names.map((name) => sync.sources[name]?.ok ?? 0);
    return Math.min(...times) || null;
  };
  const checks = [
    { id: 'files', label: 'File list', at: at('shared_files'), limit: 8 * HOUR, every: 'Every 3 hours, when the phone is online',
      fix: 'On Graphene, run this. If it still fails, open Termux on the phone.', command: 'systemctl --user start phonesync-usage.service' },
    { id: 'usage', label: 'App use', at: at('app_usage'), limit: 1.5 * DAY, every: 'Every 3 hours, when ADB is connected',
      fix: 'Plug the phone into Graphene, then run this.', command: 'systemctl --user start phonesync-usage.service' },
    { id: 'records', label: 'SMS, contacts and calendar', at: at('sms', 'calls', 'contacts', 'events'), limit: 7 * DAY, every: 'Only when you run it',
      fix: 'Run this on Graphene. It works over Tailscale unless the phone has restarted since USB debugging was last set up.', command: RESYNC },
    { id: 'readera', label: 'ReadEra reading positions', at: exportTime(sync.sources.readera), limit: 14 * DAY, every: 'Only when you back up in ReadEra',
      fix: 'In ReadEra, save a backup to Documents/PhoneSync/ReadEra. The next sync picks it up.' },
    { id: 'antennapod', label: 'AntennaPod podcasts', at: exportTime(sync.sources.antennapod) ?? at('antennapod'), limit: 14 * DAY, every: 'Daily, once turned on',
      fix: 'In AntennaPod, turn on automatic database export to Documents/PhoneSync/AntennaPod.' },
  ].map((c) => {
    const saved = live?.exports?.[c.id];
    if (saved && c.at && dayStart(saved) === dayStart(c.at)) c.at = saved; // same export, with its real time
    const state = !c.at ? 'never' : now - c.at > c.limit ? 'late' : 'ok';
    // An export newer than the archive's is on its way: nothing to fix. Compare days, since the archive only knows the day.
    return saved && state !== 'ok' && now - saved < c.limit && dayStart(saved) > (c.at ?? 0)
      ? { ...c, state: 'moving', at: saved, every: 'Saved on the phone. It gets here after the next sync.' } : { ...c, state };
  });
  if (messages?.smsError) checks.push({ id: 'sms-live', label: 'New SMS as they arrive', at: null, state: 'never', every: 'Each time you open this page, once allowed',
    fix: 'On the phone: Settings → Apps → Termux:API → Permissions → allow Contacts. Termux won’t list SMS without it.' });
  if (live && !live.ok && live.error) checks.unshift({ id: 'live', label: 'Phone', at: live.at ?? null, state: 'late', every: 'Each time you open this page', fix: `${live.error}.`,
    ...(/Termux/.test(live.error) && { fix: `${live.error}. Open Termux on the phone and run this.`, command: '~/.termux/boot/start-sshd' }) });
  return checks;
}

/** Local midnight of the day holding `t`. */
export const dayStart = (t) => new Date(t).setHours(0, 0, 0, 0);
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** Group half-hour buckets into this browser's days: [{day, secs, unlocks, apps: Map, buzzes: Map}], oldest first. */
export function usageDays(usage) {
  const days = new Map();
  const of = (bucket) => {
    const day = dayStart(bucket * usage.bucket * 1000);
    if (!days.has(day)) days.set(day, { day, secs: 0, unlocks: 0, apps: new Map(), buzzes: new Map(), slots: [] });
    return days.get(day);
  };
  const add = (map, key, n) => map.set(key, (map.get(key) ?? 0) + n);
  for (const [bucket, app, secs] of usage.screen) {
    const day = of(bucket);
    day.secs += secs;
    day.slots.push([bucket * usage.bucket * 1000 - day.day, secs]);
    add(day.apps, usage.apps[app], secs);
  }
  for (const [bucket, n] of usage.unlocks) of(bucket).unlocks += n;
  for (const [bucket, app, n] of usage.buzzes) add(of(bucket).buzzes, usage.apps[app], n);
  return [...days.values()].sort((a, b) => a.day - b.day);
}

/** The median of the 7 days before `day`, up to the same time of day when `day` is the last, partial one. */
export function usual(days, day, usage) {
  const index = days.indexOf(day);
  const cut = index === days.length - 1 ? usage.to - day.day : DAY;
  const before = days.slice(Math.max(0, index - 7), index).filter((d) => d.day > usage.from); // skip the partial first day
  return before.length < 3 ? null : median(before.map((d) => d.slots.reduce((sum, [at, secs]) => sum + (at < cut ? secs : 0), 0)));
}
