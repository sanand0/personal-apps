import test from 'node:test';
import assert from 'node:assert/strict';
import * as m from '../phone/model.js';

const now = Date.UTC(2026, 11, 29, 16);
const H = 3600e3;

test('notifications: people first, businesses with apps, headers dropped, hidden codes explained', () => {
  const n = (app, title, text, t = 0) => ({ app, title, text, t });
  const sms = 'com.google.android.apps.messaging';
  const got = m.sortNotifications([
    n('com.whatsapp', 'Priya', 'Lunch?', 5), n('com.whatsapp', 'WhatsApp', '10 messages from 5 chats', 6), n('com.openai.chatgpt', '', ''),
    n(sms, 'AD-MYBANK-S', 'debited'), n(sms, '+65 8123 4567', 'Hi'), n(sms, 'Asha Rao', 'Hi'), n(sms, '', 'Sensitive notification content hidden', 9),
    n('com.tailscale.ipn', '', 'Connected'), n('com.android.soundrecorder', 'Recorder', 'Saved'),
  ]);
  assert.deepEqual(got.people.map((x) => x.title), ['Priya', '+65 8123 4567', 'Asha Rao']);
  assert.deepEqual(got.apps.map((x) => x.title), ['Hidden by Android', 'AD-MYBANK-S', 'Recorder']);
  assert.equal(got.system.length, 1);
  assert.deepEqual(m.sortNotifications([n('x', 'A', 'same', 1), n('x', 'A', 'same', 3), n('x', 'A', 'new', 2)]).apps.map((x) => [x.text, x.t, x.times]), [['same', 3, 2], ['new', 2, 1]]);
});

test('unreturned calls: a later conversation clears earlier misses, spam and old calls stay out, contacts lead', () => {
  const c = (number, kind, ago, name = '', spam = false) => ({ number, kind, t: now - ago * H, name, spam });
  const got = m.unreturned([
    c('+919800000001', 'missed', 5), c('+919800000001', 'missed', 6),
    c('+919800000002', 'missed', 3), c('9800000002', 'out', 2),
    c('+919800000003', 'missed', 1), c('+919800000003', 'in', 4), c('+919800000003', 'missed', 9),
    c('+919800000004', 'missed', 9, 'Amma'), c('+919800000005', 'missed', 1, '', true), c('+919800000006', 'missed', 24 * 8),
  ], now);
  assert.deepEqual(got.map((x) => [x.name || x.number.slice(-1), x.times]), [['Amma', 1], ['3', 1], ['1', 2]]);
});

test('codes and money in SMS', () => {
  assert.equal(m.code('482913 is your OTP for login at 12:30. Valid till 29-12-2026'), '482913');
  assert.equal(m.code('Your verification code: 1234'), '1234');
  assert.equal(m.code('OTP for Rs 5000.00 on card XX1004 is 771203'), '771203');
  assert.equal(m.code('My Bank Acct XX123 debited for Rs 24.00. Call 18001234'), '');
  assert.ok(m.isMoney('My Bank Acct XX123 debited for Rs 24.00 on 19-Sep-26'));
  assert.ok(m.isMoney('S$12.50 paid to KOPITIAM'));
  assert.ok(!m.isMoney('Your payment method needs an update'));
});

test('files: kind, WhatsApp folder, search', () => {
  const wa = m.fileRow(['Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/Sent/IMG-1.jpg', 5, 1, 'Sumeer · Great catching up']);
  assert.deepEqual([wa.kind, wa.whatsapp, wa.folder], ['photos', true, 'WhatsApp Images / Sent']);
  assert.equal(m.fileRow(['Download/a.apk', 5, 1]).kind, 'documents');
  assert.ok(m.matches('sumeer great', wa.name, wa.note));
  assert.ok(!m.matches('sumeer bad', wa.name, wa.note));
});

test('sync: an old export is late even when its sync ran today; missing sources say never', () => {
  const ok = now - 2 * H;
  const sync = { sources: { shared_files: { ok }, app_usage: { ok }, sms: { ok: now - 20 * m.DAY }, calls: { ok }, contacts: { ok }, events: { ok },
    readera: { ok, export: '/x/ReadEra_2026-11-24_15.01.bak' } }, runs: [] };
  const state = Object.fromEntries(m.syncChecks({ live: { ok: true }, sync, messages: { smsError: 'permission' } }, now).map((c) => [c.id, c.state]));
  assert.deepEqual(state, { files: 'ok', usage: 'ok', records: 'late', readera: 'late', antennapod: 'never', 'sms-live': 'never' });
  assert.equal(m.syncChecks({ live: { ok: false, error: 'Offline' }, sync, messages: {} }, now)[0].id, 'live');
});

test('usage: days are local, and today is compared with the same hours of earlier days', () => {
  const midnight = m.dayStart(now);
  const bucket = (day, hour) => (midnight - day * m.DAY + hour * H) / 1000 / 1800;
  const screen = [];
  for (let d = 5; d >= 1; d--) screen.push([bucket(d, 9), 0, 600], [bucket(d, 21), 1, 3000]);
  screen.push([bucket(0, 9), 0, 900]);
  const usage = { from: midnight - 9 * m.DAY, to: midnight + 12 * H, bucket: 1800, apps: ['com.whatsapp', 'x.y'], screen, unlocks: [[bucket(0, 9), 3]], buzzes: [[bucket(0, 9), 0, 2]] };
  const days = m.usageDays(usage);
  assert.equal(days.length, 6);
  assert.deepEqual([days[5].secs, days[5].unlocks, days[5].buzzes.get('com.whatsapp')], [900, 3, 2]);
  assert.equal(m.usual(days, days[5], usage), 600);
  assert.equal(m.usual(days, days[4], usage), 3600);
  assert.equal(m.usual(days, days[1], usage), null);
});

test('battery and names', () => {
  assert.equal(m.batteryHours([[0, 4_400_000], [H, 4_100_000], [2 * H, 4_000_000]]), 20);
  assert.equal(m.batteryHours([[0, 4_400_000], [H / 2, 4_100_000]]), null); // too short to judge
  assert.equal(m.batteryHours([]), null);
  assert.equal(m.appName('com.google.android.apps.maps'), 'Maps');
  assert.equal(m.appName('sg.com.singaporepower.spservices'), 'Spservices');
});

test('timeline: one list, an SMS replaces its notification, missed calls and people wait', () => {
  const sms = 'com.google.android.apps.messaging';
  const items = m.timeline({
    notifications: [{ app: sms, title: '', text: 'Sensitive notification content hidden', t: now - 1000, key: 'a' }, { app: 'com.whatsapp', title: 'Priya', text: 'Hi', t: now - 5000, key: 'b' },
      { app: 'com.google.android.apps.walletnfcrel', title: 'BOOKSHOP', text: 'US$20.00 with Test Card', t: now - 9000, key: 'c' }],
    calls: [{ t: now - 2000, kind: 'missed', number: '+919800000001', name: 'Asha', secs: 5 }, { t: now - 3000, kind: 'missed', number: '9800000001', name: 'Asha', secs: 5 }],
    sms: [{ t: now - 1500, from: 'CP-METROX-T', name: '', text: '4821 is the OTP to log in' }],
    files: [m.fileRow(['DCIM/Camera/a.jpg', 1, now - 7000]), m.fileRow(['DCIM/Camera/b.jpg', 1, now - 8000]), m.fileRow(['Documents/PhoneSync/ReadEra/x.bak', 1, now])],
  }, now);
  assert.deepEqual(items.map((i) => [i.type, i.kind, i.who, i.waiting]), [['sms', 'code', 'CP-METROX-T', true], ['calls', 'missed', 'Asha', true], ['calls', 'missed', 'Asha', false],
    ['people', 'note', 'Priya', true], ['files', 'photos', 'Camera', undefined], ['files', 'photos', 'Camera', undefined], ['apps', 'money', 'BOOKSHOP', false]]);
  const folded = m.fold(items);
  assert.deepEqual(folded.map((i) => i.files?.length ?? i.times), [undefined, 2, 1, 2, 1]);
  assert.equal(items[4].files.length, 1); // folding copies
  const titles = (by, sort) => m.arrange(items, by, sort, () => 'Today').map((g) => g.title);
  assert.deepEqual(titles('time', 'new'), ['Today']);
  assert.deepEqual(titles('type', 'new'), ['People', 'Missed calls', 'One-time codes', 'Money', 'Files']);
  assert.deepEqual(titles('person', 'name'), ['Asha', 'BOOKSHOP', 'Camera', 'CP-METROX-T', 'Priya']);
  assert.equal(m.arrange(items, 'time', 'old', () => 'x')[0].items[0].who, 'BOOKSHOP');
});

test('amounts and SMS kinds', () => {
  assert.deepEqual(m.amount('Acct XX123 debited for Rs 455.00 on 08-Dec-26; amazon credited'), { text: '₹455', way: 'out' });
  assert.deepEqual(m.amount('INR 1,20,000.50 credited to your account'), { text: '₹1,20,000.50', way: 'in' });
  assert.deepEqual(m.amount('US$20.00 with Test Card'), { text: 'US$20', way: 'out' });
  assert.deepEqual(m.amount('S$12.50 paid'), { text: 'S$12.50', way: '' });
  assert.equal(m.amount('your payment of Rs. 512.50 was unsuccessful').way, '');
  assert.equal(m.amount('we have received payment of Rs. 512.50 for your Airtel mobile').way, '');
  assert.equal(m.amount('debited for Rs 11000.00').text, '₹11,000');
  assert.equal(m.code('For assistance, call 1950. Please verify your details'), '');
  assert.deepEqual([m.code('2031 is your OTP'), m.code('Your OTP: 1984'), m.code('OTP is 1999')], ['2031', '1984', '1999']);
  assert.equal(m.amount('no money'), null);
  assert.equal(m.smsKind('SingPost has delivered your parcel'), 'parcel');
  assert.equal(m.smsKind('Hello'), 'text');
  assert.deepEqual([m.initials('Asha Rao'), m.initials('+91 98'), m.initials('~ மஹா')], ['AR', '', 'ம']);
});

test('tree: totals roll up, WhatsApp is lifted, order applies at every level', () => {
  const files = [['DCIM/Camera/b.jpg', 5, 3], ['DCIM/Camera/a.jpg', 1, 9], ['DCIM/c.jpg', 1, 1], ['Android/media/com.whatsapp/WhatsApp/Media/WhatsApp Images/x.jpg', 9, 2]].map((f) => m.fileRow(f));
  const root = m.tree(files, m.fileOrder('size', true));
  assert.deepEqual(root.folders.map((d) => [d.path, d.count, d.size, d.t]), [['WhatsApp', 1, 9, 2], ['DCIM', 3, 7, 9]]);
  assert.deepEqual(root.folders[1].folders[0].files.map((f) => f.name), ['b.jpg', 'a.jpg']);
  assert.deepEqual(m.tree(files, m.fileOrder('name', false)).folders[0].folders[0].files.map((f) => f.name), ['a.jpg', 'b.jpg']);
});

test('sync: a fresh export on the phone is on its way, not late', () => {
  const sync = { sources: { readera: { ok: now, export: 'ReadEra_2026-11-24.bak' } }, runs: [] };
  const state = Object.fromEntries(m.syncChecks({ live: { ok: true, exports: { readera: Date.UTC(2026, 10, 24, 7), antennapod: now - H } }, sync, messages: {} }, now).map((c) => [c.id, c.state]));
  assert.deepEqual([state.readera, state.antennapod], ['late', 'moving']);
});
