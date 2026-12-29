"""Tests for phone_store.py: parsing what the phone says, merging it with the archive, and serving files."""
import http.client
import http.server
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import acv  # noqa: E402
import phone_store as ps  # noqa: E402

M = 'm4rker'


def output(**parts):
    return ''.join(f'\n{M} {name}\n{text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)}' for name, text in parts.items())


def fake_ssh(folder: Path, sdcard: Path) -> list[str]:
    """Stands in for ssh: runs the script here, with /sdcard mapped to a folder."""
    script = folder / 'ssh.sh'
    script.write_text(f'#!/bin/bash\nsed "s#/sdcard#{sdcard}#g" | bash -s\n')
    script.chmod(0o755)
    return [str(script)]


class ParseTest(unittest.TestCase):
    def test_times_use_the_phones_zone_and_failures_stay_separate(self):
        snap = ps.parse_live(output(
            tz='+0530', battery={'percentage': 92}, sms={'error': 'Please grant READ_CONTACTS'},
            notifications=[{'packageName': 'com.whatsapp', 'title': 'A', 'content': 'line\u2028two', 'when': '2026-12-29 21:05:48', 'key': 'k'},
                           {'packageName': 'x', 'title': 'B', 'lines': ['one', 'two'], 'when': 'bad'}],
            calls=[{'name': 'Airtel Warning: SPAM Loans', 'phone_number': '+918000000001', 'type': 'MISSED', 'date': '2026-12-29 18:28:20', 'duration': '01:05', 'sim_id': '2'}],
            location={'latitude': 1.0, 'longitude': 2.0, 'elapsedMs': 5000},
            wifi={'ssid': 'Home', 'bssid': 'aa:bb'}, storage='Filesystem x\n/dev/fuse 100 40 60 40% /storage', files='5.5\t10\tDCIM/a b.jpg'), M)
        self.assertEqual(snap['notifications'][0]['t'], 1798558548000)  # 21:05:48 in India
        self.assertEqual(snap['notifications'][0]['text'], 'line\u2028two')
        self.assertEqual((snap['notifications'][1]['t'], snap['notifications'][1]['text']), (None, 'one\ntwo'))
        self.assertEqual({k: snap['calls'][0][k] for k in ('kind', 'name', 'spam', 'secs')}, {'kind': 'missed', 'name': 'Loans', 'spam': True, 'secs': 65})
        self.assertEqual(snap['location'], {'t': snap['at'] - 5000, 'lat': 1.0, 'lon': 2.0, 'accuracy': None})
        self.assertNotIn('bssid', snap['wifi'])
        self.assertEqual(snap['storage'], {'total': 102400, 'free': 61440})
        self.assertEqual(snap['files'], [['DCIM/a b.jpg', 10, 5500]])
        self.assertEqual(snap['errors']['sms'], 'Please grant READ_CONTACTS')
        self.assertIn('volume', snap['errors'])  # no answer at all

    def test_drain_restarts_after_charging(self):
        used = lambda charge: {'status': 'DISCHARGING', 'charge_counter': charge}
        samples = ps.discharge([], used(5000), 0)
        samples = ps.discharge(samples, used(4000), 3600_000)
        self.assertEqual(samples, [[0, 5000], [3600_000, 4000]])
        self.assertEqual(ps.discharge(samples, used(4900), 7200_000), [[7200_000, 4900]])
        self.assertEqual(ps.discharge(samples, {'status': 'CHARGING', 'charge_counter': 4100}, 7200_000), [])
        self.assertEqual(len(ps.discharge(samples, used(3000), 12 * 3600_000 + 1)), 2)  # the first is over 12 hours old

    def test_screen_time_ends_at_the_next_app_or_screen_off_and_splits_half_hours(self):
        spent = ps.foreground([
            (1700, 'ACTIVITY_RESUMED', 'a', 'x'), (1900, 'ACTIVITY_RESUMED', 'b', 'y'), (1901, 'ACTIVITY_PAUSED', 'a', 'x'),
            (2000, 'SCREEN_NON_INTERACTIVE', 'android', ''), (2100, 'ACTIVITY_PAUSED', 'b', 'y'),
            (2200, 'ACTIVITY_RESUMED', 'com.miui.home', 'h'), (2300, 'ACTIVITY_PAUSED', 'com.miui.home', 'h')])
        self.assertEqual(dict(spent), {(0, 'a'): 100, (1, 'a'): 100, (1, 'b'): 100})


@unittest.skipIf(os.name == 'nt', 'the stand-in phone is a shell script')
class StoreTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.sdcard = self.root / 'sdcard'
        (self.sdcard / 'DCIM').mkdir(parents=True)
        (self.sdcard / 'secret.txt').write_text('no')
        (self.sdcard / 'DCIM' / "it's; $(x).jpg").write_bytes(bytes(range(256)) * 400)
        self.archive = self.root / 'docs' / 'data' / 'phone-abc'
        (self.archive / 'runs').mkdir(parents=True)
        self.cfg = acv.load_config('/nonexistent') | {
            'docs': self.root / 'docs', 'cache': self.root / 'cache', 'db': self.root / 'state.sqlite', 'swipe': self.root / 'swipe', 'chats_data': None,
            'todo': {'enabled': False}, 'users': ['me@example.com'], 'origin': 'https://p.example:8443', 'home_origin': 'https://p.example',
            'phone': {'ssh': fake_ssh(self.root, self.sdcard)}}
        self.write('calls', '1', [{'date': 1000, 'type': 1, 'name': 'Asha', 'number': '+919800000001', 'duration': 5},
                                  {'date': 9_000_400, 'type': 3, 'name': None, 'number': '9800000001', 'duration': 5}])
        self.write('sms', '1', [{'date': 2000, 'address': '+919800000001', 'body': 'Hi', 'type': 1}])
        wa = '/sdcard/' + ps.WHATSAPP
        self.write('shared_files', '1', [
            {'path': '/sdcard/DCIM/gone.jpg', 'size': 1, 'mtime': 1}, {'path': wa + 'WhatsApp Images/a.jpg', 'size': 2, 'mtime': 2},
            {'path': wa + '.Statuses/b.jpg', 'size': 2, 'mtime': 2}, {'path': '/sdcard/Android/data/c.jpg', 'size': 2, 'mtime': 2}])
        self.store = ps.PhoneStore(self.cfg)

    def write(self, name, version, rows):
        path = self.archive / f'{name}--{version}.jsonl'
        path.write_text(''.join(json.dumps({'_sync': {'missing_since': None}, 'data': row}, separators=(',', ':')) + '\n' for row in rows))
        manifest = self.archive / 'manifest.json'
        sources = json.loads(manifest.read_text())['sources'] if manifest.exists() else {}
        manifest.write_text(json.dumps({'sources': sources | {name: {'path': path.name, 'rows': len(rows)}}}))

    def test_live_replaces_the_archive_from_where_it_starts(self):
        self.store.snap = {'calls': [ps.call(9_000_000, 'MISSED', '', '9800000001', 5, 2)], 'errors': {}}  # Termux drops the 400 ms
        got = self.store.messages()
        self.assertEqual([c['t'] for c in got['calls']], [9_000_000, 1000])
        self.assertEqual([c['name'] for c in got['calls']], ['Asha', 'Asha'])  # named from another call by the same number
        self.assertEqual([(m['text'], m['name']) for m in got['sms']], [('Hi', 'Asha')])
        self.store.snap = {}
        self.assertEqual([c['t'] for c in self.store.messages()['calls']], [9_000_400, 1000])

    def test_a_manifest_that_arrives_before_its_file_uses_the_older_copy(self):
        manifest = json.loads((self.archive / 'manifest.json').read_text())
        manifest['sources']['sms']['path'] = 'sms--2.jsonl'
        (self.archive / 'manifest.json').write_text(json.dumps(manifest))
        self.assertEqual(len(self.store.messages()['sms']), 1)
        self.write('sms', '2', [{'date': 1, 'body': 'a'}, {'date': 2, 'body': 'b'}])
        self.assertEqual(len(self.store.messages()['sms']), 2)

    def test_sync_reports_the_last_success_per_source(self):
        run = lambda day, status, **more: {'started': f'2026-12-{day}T00:00:00+00:00', 'sources': {'sms': {'status': status, 'added': 2, 'changed': 1}}, **more}
        for name, body in {'a': run('01', 'ok'), 'b': run('05', 'skipped', transport='ssh'), 'c': {'run_id': 'migration'}}.items():
            (self.archive / 'runs' / f'{name}.json').write_text(json.dumps(body))
        (self.archive / 'runs' / 'half.json').write_text('{"started"')
        got = self.store.sync()
        self.assertEqual(got['sources']['sms'], {'ok': 1796083200000, 'export': None, 'total': None, 'rows': 1})
        self.assertEqual([(r['transport'], r['sources'], r['failed']) for r in got['runs']], [('ssh', {}, []), ('adb', {'sms': 3}, [])])

    def test_an_unreachable_phone_keeps_the_last_answer(self):
        self.store.fetch()  # no Termux here, but the script runs: only the file list and storage answer
        self.assertEqual(self.store.error, '')
        self.assertIn('battery', self.store.snap['errors'])
        broken = ps.PhoneStore(self.cfg | {'phone': {'ssh': ['/bin/sh', '-c', 'echo "connect to host: Connection timed out" >&2; exit 255', 'sh']}})
        got = broken.live()
        self.assertEqual((got['ok'], got['error']), (False, 'The phone is offline, or Tailscale is off on it'))
        self.assertTrue(got['at'])  # from the file the first store saved
        gone = ps.PhoneStore(self.cfg | {'phone': {'ssh': ['/bin/sh', '-c', 'exec <&-; echo "Connection refused" >&2; exit 255', 'sh']}})
        self.assertEqual(gone.live()['error'], 'The phone is online, but its Termux SSH server has stopped')
        off = ps.PhoneStore(self.cfg | {'phone': {'host': ''}, 'cache': self.root / 'none'}).live()
        self.assertEqual((off['ok'], off['error']), (False, 'Live phone access is off'))

    def test_the_phone_is_never_asked_to_run_much_at_once(self):
        # Android kills Termux's SSH server when Termux has over 32 processes; it idles at 17 and a command adds about 3.
        bin = self.root / 'bin'
        bin.mkdir()
        log = self.root / 'running'
        (self.root / 'libexec').mkdir()
        for command in (bin / 'termux-sms-list', self.root / 'libexec' / 'termux-api'):
            command.write_text(f'#!/bin/bash\necho + >>{log}\nsleep .05\necho - >>{log}\necho "{{}}"\n')
            command.chmod(0o755)
        script = self.root / 'ssh.sh'
        script.write_text(script.read_text().replace('#!/bin/bash\n', f'#!/bin/bash\nexport PATH={bin}:$PATH PREFIX={self.root}\n'))
        self.store.live()
        running = most = 0
        for sign in log.read_text().split():
            running += 1 if sign == '+' else -1
            most = max(most, running)
        self.assertEqual((self.store.error, self.store.snap['errors'], most), ('', {}, 1))
        self.assertEqual(self.store.snap['files'][0][:2], ["DCIM/it's; $(x).jpg", 102400])
        with self.store.run('sleep 5'):
            self.assertFalse(self.store.session.acquire(blocking=False))
        self.assertTrue(self.store.session.acquire(blocking=False))  # released, even though it was cut short

    def test_http_files_ranges_and_refusals(self):
        svc = acv.Service(self.cfg)
        name = "DCIM/it's; $(x).jpg"
        svc.phone.snap = {'files': [[name, 102400, 5000], ['DCIM/deleted.jpg', 5, 1]]}
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), acv.make_handler(svc))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(svc.store.db.close)

        def req(path, host='p.example:8443', **headers):
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=10)
            conn.request('GET', path, headers={'Host': host, 'Tailscale-User-Login': 'me@example.com', **headers})
            reply = conn.getresponse()
            body = reply.read()
            conn.close()
            return reply.status, dict(reply.getheaders()), body
        url = '/phone/api/file?path=' + quote(name)
        content = bytes(range(256)) * 400
        status, headers, body = req(url)
        self.assertEqual((status, headers['Content-Type'], body), (200, 'image/jpeg', content))
        self.assertTrue(headers['Content-Disposition'].startswith('inline'))
        self.assertIn('sandbox', headers['Content-Security-Policy'])
        self.assertTrue(req(url + '&download=1')[1]['Content-Disposition'].startswith('attachment'))
        status, headers, body = req(url, Range='bytes=100-199')
        self.assertEqual((status, headers['Content-Range'], body), (206, 'bytes 100-199/102400', content[100:200]))
        status, headers, body = req(url, Range='bytes=102000-')
        self.assertEqual((status, body), (206, content[102000:]))
        self.assertEqual(req(url, Range='bytes=999999-')[0], 416)
        self.assertEqual(req('/phone/api/file?path=DCIM/deleted.jpg')[0], 404)
        for path in ('secret.txt', 'DCIM/../secret.txt', '/etc/passwd', ''):  # only listed files
            self.assertEqual(req('/phone/api/file?path=' + path)[0], 404, path)
        listed = [f[0] for f in json.loads(req('/phone/api/files')[2])]
        self.assertEqual(listed, [name, ps.WHATSAPP + 'WhatsApp Images/a.jpg', 'DCIM/deleted.jpg'])
        self.assertEqual(req('/phone/')[0], 200)
        self.assertEqual(req('/phone/api/nope')[0], 404)
        self.assertEqual(req('/phone/api/sync', **{'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(req('/phone/api/sync', **{'Tailscale-User-Login': 'other@example.com'})[0], 403)
        self.assertEqual(req('/phone/api/sync', host='p.example')[0], 404)
        self.assertEqual(req('/phone/', host='p.example')[1]['Location'], 'https://p.example:8443/phone/')

    def test_thumbnails_are_made_in_batches_once_and_survive_failures(self):
        bin = self.root / 'bin'
        bin.mkdir()
        log = self.root / 'made'
        (bin / 'ffmpeg').write_text(f'#!/bin/bash\necho x >>{log}\ncase "$*" in *bad*) exit 1;; esac\nprintf "JPEG\\n%s" "$*" | head -c 60\n')
        (bin / 'ffmpeg').chmod(0o755)
        script = self.root / 'ssh.sh'
        sessions = self.root / 'sessions'
        script.write_text(script.read_text().replace('#!/bin/bash\n', f'#!/bin/bash\nexport PATH={bin}:$PATH\necho x >>{sessions}\n'))
        names = [f'DCIM/{i}.jpg' for i in range(10)] + ['DCIM/bad.jpg']
        self.store.snap = {'files': [[name, 5, 9] for name in names]}
        with ThreadPoolExecutor(len(names)) as pool:
            images = list(pool.map(self.store.thumb, names))
        self.assertTrue(all(image.startswith(b'JPEG\n') for image in images[:-1]))
        self.assertEqual(images[-1], b'')
        self.assertLessEqual(len(sessions.read_text().split()), 4)
        self.assertEqual([self.store.thumb(name) for name in names], images)
        self.assertEqual(len(log.read_text().split()), len(names))  # the second time comes from disk, failures too
        with self.assertRaises(FileNotFoundError):
            self.store.thumb('secret.txt')
        self.store.snap = {'files': [['DCIM/new.jpg', 5, 9]]}
        self.store.ssh = ['/bin/sh', '-c', 'echo "Connection refused" >&2; exit 255', 'sh']
        with self.assertRaises(ps.PhoneError):
            self.store.thumb('DCIM/new.jpg')

    def test_file_types(self):
        self.assertEqual(ps.file_type('a.SVG'), ('application/octet-stream', False))
        self.assertEqual(ps.file_type('a.html'), ('application/octet-stream', False))
        self.assertEqual(ps.file_type('a.m4a'), ('audio/mp4', True))
