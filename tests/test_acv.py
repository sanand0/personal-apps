"""Tests for acv.py: parsing, indexing, sync merge rules and the HTTP service (auth, origin, failover)."""
import functools
import http.client
import http.server
import json
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import acv  # noqa: E402

CHATGPT = """---
title: "Write Codex Prompt"
date: 2026-11-30T14:43:10.763Z
source: "https://chatgpt.com/c/6b0d55bc-5480-83ec-9d0e-12bafd863631"
---

# User

_2026-11-30T10:53:45.841Z_

Hello

# ChatGPT

```md
# User
not a heading
```

<details>
<summary>Thinking</summary>

# User
also not a heading

</details>

Answer
"""

CLAUDE = """# User

- Link: https://claude.ai/chat/897a2492-c2ad-4fb3-90bb-cebd8906f8f2
- Updated: 2026-11-26T16:22:53.896000Z

## Summary

Preamble

## human

Hi

## assistant

# User
Level-1 heading inside a level-2 export is content.
"""


class Parsing(unittest.TestCase):
    def test_roles_skip_fences_details_and_other_levels(self):
        self.assertEqual([r for _, r in acv.role_lines(CHATGPT)], ['User', 'ChatGPT'])
        # Line 0 is the title even if it looks like a role; '# User' at level 1 is content here.
        self.assertEqual([r for _, r in acv.role_lines(CLAUDE)], ['human', 'assistant'])

    def test_headers(self):
        self.assertEqual(acv.read_header(CHATGPT)['link'], 'https://chatgpt.com/c/6b0d55bc-5480-83ec-9d0e-12bafd863631')
        self.assertEqual(acv.read_header(CHATGPT)['title'], 'Write Codex Prompt')
        meta = acv.read_header(CLAUDE)
        self.assertEqual(meta['title'], 'User')
        self.assertTrue(meta['link'].endswith('cebd8906f8f2'))
        self.assertIsNotNone(acv.parse_time('Aug 17, 2026, 9:39 AM'))


def make_docs(root: Path) -> Path:
    (root / 'chatgpt').mkdir(parents=True)
    (root / 'claude').mkdir()
    (root / 'chatgpt' / 'Write Codex Prompt.md').write_text(CHATGPT)
    (root / 'claude' / 'x.md').write_text(CLAUDE)
    (root / 'claude' / 'no link.md').write_text('# Note\n\nJust text\n')
    (root / 'claude' / 'ignored.json').write_text('{}')
    return root


class Indexing(unittest.TestCase):
    def test_mirror_ids_hardlinks_and_idempotence(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            cfg = acv.load_config(str(tmp / 'none.json'))
            cfg.update(docs=make_docs(tmp / 'docs'), www=tmp / 'www', cache=tmp / 'cache', host='test')
            stats = acv.build_mirror(cfg, acv.Indexer(cfg))
            self.assertEqual(stats['entries'], 3)
            data = json.loads((tmp / 'www' / 'index.json').read_text())
            ids = {e['id']: e for e in data['entries']}
            self.assertIn('6b0d55bc-5480-83ec-9d0e-12bafd863631', ids)  # host-independent: provider UUID
            self.assertEqual(ids['6b0d55bc-5480-83ec-9d0e-12bafd863631']['n'], 2)
            self.assertTrue(any(i.startswith('h-') for i in ids))  # no link: hash of source + filename
            self.assertFalse(list((tmp / 'www' / 'c').glob('*.json')))  # only Markdown is exposed
            again = acv.build_mirror(cfg, acv.Indexer(cfg))
            self.assertEqual((again['linked'], again['index_changed']), (0, False))  # write only if changed
            (tmp / 'docs' / 'claude' / 'no link.md').unlink()
            self.assertEqual(acv.build_mirror(cfg, acv.Indexer(cfg))['removed'], 1)


class Sync(unittest.TestCase):
    def test_last_user_edit_wins(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = acv.Store(Path(tmp) / 's.sqlite')
            store.put('dev-a', [{'c': 'conv-0001', 'f': 'pos', 'v': {'m': 5}, 't': 2000}])
            store.put('dev-b', [{'c': 'conv-0001', 'f': 'pos', 'v': {'m': 1}, 't': 1000}])  # stale device syncs later
            rows = store.since(0)['rows']
            self.assertEqual(rows[0]['v'], {'m': 5})
            future = int(time.time() * 1000) + 10 * 86400_000
            store.put('dev-b', [{'c': 'conv-0001', 'f': 'pos', 'v': {'m': 9}, 't': future}])
            self.assertLess(store.since(0)['rows'][0]['t'], future)  # fast clocks are capped
            seq = store.since(0)['seq']
            self.assertEqual(store.since(seq)['rows'], [])
            self.assertEqual(len(store.since(seq + 100)['rows']), 1)  # cursor ahead of server: resend all

    def test_validation(self):
        ok = {'device': 'dev-a', 'changes': [{'c': 'conv-0001', 'f': 'read', 'v': {'u': 3}, 't': 1}]}
        self.assertEqual(acv.validate_changes(ok)[0], 'dev-a')
        star = {'device': 'dev-a', 'changes': [{'c': 'conv-0001', 'f': 'star', 'v': True, 't': 1}]}
        self.assertEqual(len(acv.validate_changes(star)[1]), 1)  # stars sync across devices
        for bad in [{'device': 'x', 'changes': []}, {'device': 'dev-a', 'changes': [{'c': '../x', 'f': 'pos', 'v': 1, 't': 1}]},
                    {'device': 'dev-a', 'changes': [{'c': 'conv-0001', 'f': 'evil', 'v': 1, 't': 1}]}]:
            with self.assertRaises(ValueError):
                acv.validate_changes(bad)

    def test_chats_journal_precedes_state_and_replays_capped_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            journal = acv.ChatsJournal(root / 'chats')
            store = acv.Store(root / 'state.sqlite', journal)
            future = int(time.time() * 1000) + 10 * 86400_000
            result = store.put('dev-a', [{'c': 'conv-0001', 'f': 'pos', 'v': 7, 't': future}],
                               browser_device_id='12345678-1234-1234-1234-123456789abc')
            event = json.loads(next((root / 'chats').glob('events-*.jsonl')).read_text().splitlines()[0])
            self.assertEqual(result['applied'], 1)
            self.assertEqual(event['client_time'], future)
            self.assertLess(event['state_time'], future)
            store.db.close()
            db = root / 'state.sqlite'
            db.unlink()
            replayed = acv.Store(db, acv.ChatsJournal(root / 'chats'))
            self.assertEqual(replayed.since(0)['rows'][0]['t'], event['state_time'])
            replayed.db.close()

    def test_chats_journal_ordered_batch_and_tail_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            journal = acv.ChatsJournal(root / 'chats')
            store = acv.Store(root / 'state.sqlite', journal)
            changes = [{'c': 'conv-0001', 'f': 'pos', 'v': 1, 't': 2000},
                       {'c': 'conv-0001', 'f': 'pos', 'v': 2, 't': 1000}]
            self.assertEqual(store.put('dev-a', changes)['applied'], 1)
            path = next((root / 'chats').glob('events-*.jsonl'))
            with path.open('ab') as stream:
                stream.write(b'{"broken":')
            partial = b'{"broken":'
            partial_path = path.with_suffix(f'.{acv.hashlib.sha256(partial).hexdigest()[:16]}.partial')
            partial_path.write_bytes(partial)
            store.db.close()
            recovered = acv.ChatsJournal(root / 'chats')
            recovered.load()
            self.assertEqual(len(recovered.rows), 1)
            self.assertEqual(list((root / 'chats').glob('*.partial'))[0].read_bytes(), b'{"broken":')
            recovered.append([{'conv': 'conv-0002', 'field': 'read', 'value': True, 'client_time': 3000,
                               'device': 'dev-a', 'seq': 2, 'server_time': acv.dt.datetime.now(acv.dt.timezone.utc).isoformat()}])
            self.assertTrue(path.read_bytes().endswith(b'\n'))

    def test_valid_unterminated_event_is_retained_before_append(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'chats'
            root.mkdir()
            path = root / 'events-2026-12.jsonl'
            event = {'conv': 'conv-0001', 'field': 'read', 'value': True, 'client_time': 1,
                     'device': 'dev-a', 'seq': 1, 'server_time': acv.dt.datetime.now(acv.dt.timezone.utc).isoformat()}
            path.write_text(json.dumps(event))
            journal = acv.ChatsJournal(root)
            journal.load()
            next_event = event | {'conv': 'conv-0002', 'seq': 2}
            journal.append([next_event])
            lines = path.read_text().splitlines()
            self.assertEqual([json.loads(line)['seq'] for line in lines], [1, 2])

    def test_journal_append_precedes_sqlite_upsert(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            journal = acv.ChatsJournal(root / 'chats')
            store = acv.Store(root / 'state.sqlite', journal)
            append = journal.append

            def check_then_append(events):
                self.assertIsNone(store.db.execute('SELECT 1 FROM state WHERE conv=?', ('conv-0001',)).fetchone())
                append(events)

            journal.append = check_then_append
            store.put('dev-a', [{'c': 'conv-0001', 'f': 'read', 'v': True, 't': 1}])
            self.assertEqual(store.since(0)['rows'][0]['v'], True)
            store.db.close()

    def test_broken_journal_preserves_reads_and_blocks_writes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = acv.Store(root / 'state.sqlite')
            store.put('dev-a', [{'c': 'conv-0001', 'f': 'read', 'v': True, 't': 1}])
            store.db.close()
            journal_root = root / 'chats'
            journal_root.mkdir()
            (journal_root / 'events-2026-12.jsonl').write_text('{"invalid":true}\n')
            recovered = acv.Store(root / 'state.sqlite', acv.ChatsJournal(journal_root))
            self.assertEqual(recovered.since(0)['rows'][0]['v'], True)
            with self.assertRaisesRegex(ValueError, 'journal unavailable'):
                recovered.put('dev-a', [{'c': 'conv-0002', 'f': 'read', 'v': True, 't': 1}])
            recovered.db.close()

    def test_post_append_sqlite_failure_replays_in_same_process(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            journal = acv.ChatsJournal(root / 'chats')
            store = acv.Store(root / 'state.sqlite', journal)
            store.db.execute("CREATE TRIGGER fail_state BEFORE INSERT ON state BEGIN SELECT RAISE(ABORT, 'test failure'); END")
            with self.assertRaises(Exception):
                store.put('dev-a', [{'c': 'conv-0001', 'f': 'read', 'v': True, 't': 1234}])
            store.db.execute('DROP TRIGGER fail_state')
            self.assertEqual(store.since(0)['rows'][0]['v'], True)
            self.assertEqual(store.since(0)['seq'], 1)
            store.db.close()


class Http(unittest.TestCase):
    """Run the real handler on loopback with an upstream mirror served by http.server."""
    ORIGIN = 'https://plutonium.example:8443'
    HOST = 'plutonium.example:8443'
    USER = 'me@example.com'

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        tmp = Path(cls.tmp.name)
        # Upstream ("graphene") has a newer copy of the ChatGPT chat than local ("plutonium").
        up_cfg = acv.load_config(str(tmp / 'none.json'))
        up_cfg.update(docs=make_docs(tmp / 'up'), www=tmp / 'www', cache=tmp / 'upcache', host='graphene')
        newer = tmp / 'up' / 'chatgpt' / 'Write Codex Prompt.md'
        newer.write_text(CHATGPT + '\n# User\n\nMore\n')
        local_docs = make_docs(tmp / 'local')
        old = time.time() - 3600
        import os
        os.utime(local_docs / 'chatgpt' / 'Write Codex Prompt.md', (old, old))
        acv.build_mirror(up_cfg, acv.Indexer(up_cfg))
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp / 'www'))
        handler.log_message = lambda *a: None
        cls.upstream = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        threading.Thread(target=cls.upstream.serve_forever, daemon=True).start()
        cfg = acv.load_config(str(tmp / 'none.json'))
        cfg.update(docs=local_docs, cache=tmp / 'cache', db=tmp / 'state.sqlite', host='plutonium', users=[cls.USER],
                   origin=cls.ORIGIN, upstreams=[{'name': 'graphene', 'url': f'http://127.0.0.1:{cls.upstream.server_port}'}])
        cfg.update(home_origin='https://plutonium.example', tailrun_origin='https://plutonium.example:10000',
                   ai_origin='https://plutonium.example:9931',
                   swipe=tmp / 'swipe', chats_data=tmp / 'chats', todo={'enabled': False})
        cls.svc = acv.Service(cfg)
        cls.svc.refresh_local()
        for u in cls.svc.upstreams:
            u.refresh()
        cls.svc.merge()
        cls.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), acv.make_handler(cls.svc))
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.upstream.shutdown()
        cls.svc.store.db.close()
        cls.tmp.cleanup()

    def req(self, method, path, body=None, headers=None, auth=True):
        h = {'Host': self.HOST, **({'Tailscale-User-Login': self.USER} if auth else {}), **(headers or {})}
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=10)
        conn.request(method, path, body=body, headers=h)
        r = conn.getresponse()
        data = r.read()
        conn.close()
        return r.status, dict(r.getheaders()), data

    def test_device_identity_cookie_and_explicit_rename(self):
        status, headers, body = self.req('GET', '/api/device')
        self.assertEqual(status, 200)
        cookie = headers['Set-Cookie']
        self.assertIn('personal-apps-device=', cookie)
        self.assertIn('Max-Age=315360000', cookie)
        self.assertIn('HttpOnly', cookie)
        self.assertIn('SameSite=Lax', cookie)
        self.assertIn('Secure', cookie)
        identity = json.loads(body)
        self.assertTrue(acv.DeviceStore.valid_id(identity['device_id']))
        self.assertIsNone(identity['name'])

        status, _, body = self.req('POST', '/api/device', json.dumps({'name': 'Desk laptop'}), headers={
            'Origin': self.ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json',
            'Cookie': cookie.split(';', 1)[0],
        })
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)['name'], 'Desk laptop')

    def test_origins_launcher_edits_and_namespaced_routes(self):
        home = {'Host': 'plutonium.example'}
        status, headers, body = self.req('GET', '/', headers=home)
        self.assertEqual(status, 200)
        self.assertIn("script-src 'self'", headers['Content-Security-Policy'])
        self.assertIn(b'id="shortcuts"', body)  # home/index.html, from the release
        # The launcher shares the apps' palette and fonts, but nothing else from shared/ or the apps.
        status, headers, _ = self.req('GET', '/shared/fonts/literata-latin-wght-normal.woff2', headers=home)
        self.assertEqual((status, headers['Content-Type']), (200, 'font/woff2'))
        self.assertEqual(self.req('GET', '/shared/theme.css', headers=home)[0], 200)
        self.assertEqual(self.req('GET', '/shared/theme.js', headers=home)[0], 200)
        # The file viewer lives beside the /~/ mount, so it can fetch those files without CORS.
        status, headers, body = self.req('GET', '/view?f=/~/notes.md', headers=home)
        self.assertEqual((status, headers['Content-Type']), (200, 'text/html; charset=utf-8'))
        self.assertIn("connect-src 'self'", headers['Content-Security-Policy'])
        self.assertIn(b'/view.js', body)
        self.assertEqual(self.req('GET', '/view.js', headers=home)[0], 200)
        self.assertEqual(self.req('GET', '/view.css', headers=home)[0], 200)
        self.assertEqual(self.req('GET', '/view')[0], 404)  # not on the apps' origin
        for path in ('/shared/idb.js', '/shared/fonts/../idb.js', '/chats/app.js', '/home/index.html'):
            self.assertIn(self.req('GET', path, headers=home)[0], (302, 404), path)
        for path, target in [
            ('/chats/listen.html?chat=abc', self.ORIGIN + '/chats/listen.html?chat=abc'),
            ('/swipe?view=history', self.ORIGIN + '/swipe/?view=history'),
            ('/ai', 'https://plutonium.example:9931/'),
            ('/ai/', 'https://plutonium.example:9931/'),
            ('/tailrun/editor/?x=1', 'https://plutonium.example:10000/tailrun/editor/?x=1'),
        ]:
            status, headers, _ = self.req('GET', path, headers=home)
            self.assertEqual(status, 302)
            self.assertEqual(headers['Location'], target)
        for path in ('/~/Documents/', '/chats/api/state', '/swipe/api/events', '/chats/api/state'):
            self.assertEqual(self.req('GET', path, headers=home)[0], 404)
            self.assertEqual(self.req('POST', path, headers=home)[0], 404)
        for origin in ('https://plutonium.example', 'https://plutonium.example:10000'):
            for path in ('/chats/api/state', '/swipe/api/events'):
                h = {'Origin': origin, 'Sec-Fetch-Site': 'same-site'}
                self.assertEqual(self.req('GET', path, headers=h)[0], 403)
                self.assertEqual(self.req('POST', path, headers=h)[0], 403)
        self.assertEqual(self.req('GET', '/chats/api/state')[0], 200)
        self.assertEqual(self.req('GET', '/api/state')[0], 404)  # the pre-/chats/ alias is gone
        self.assertEqual(self.req('GET', '/swipe/api/events')[0], 200)
        self.assertNotIn('Service-Worker-Allowed', self.req('GET', '/chats/sw.js')[1])
        self.assertNotIn('Service-Worker-Allowed', self.req('GET', '/swipe/sw.js')[1])

    def test_auth_and_host(self):
        self.assertEqual(self.req('GET', '/chats/api/health', auth=False)[0], 403)
        self.assertEqual(self.req('GET', '/chats/api/health', headers={'Tailscale-User-Login': 'other@example.com'})[0], 403)
        self.assertEqual(self.req('GET', '/chats/api/health', headers={'Host': 'evil.example'})[0], 403)  # DNS rebinding
        self.assertEqual(self.req('GET', '/chats/api/health')[0], 200)

    def test_static_allowlist(self):
        # The app origin's root is the launcher, on the default HTTPS port.
        self.assertEqual(self.req('GET', '/')[1]['Location'], 'https://plutonium.example/')
        self.assertEqual(self.req('GET', '/chats/')[0], 200)
        status, headers, body = self.req('GET', '/chats/sw.js')
        self.assertEqual(status, 200)
        self.assertNotIn(b'__VERSION__', body)
        self.assertEqual(self.req('GET', '/shared/vendor/marked.esm.js')[0], 200)
        for path in ('/sw.js', '/app/', '/app/sw.js'):  # retired migration routes
            self.assertEqual(self.req('GET', path)[0], 404, path)
        self.assertEqual(self.req('GET', '/chats/listen.html')[0], 200)
        for path in ['/acv.py', '/chats/../acv.py', '/deploy/config.plutonium.json', '/index.html', '/listen.html']:
            self.assertEqual(self.req('GET', path)[0], 404, path)

    def test_index_merge_prefers_newest_and_delta(self):
        status, headers, body = self.req('GET', '/chats/api/index')
        data = json.loads(body)
        self.assertEqual(data['count'], 3)
        e = next(x for x in data['entries'] if x['source'] == 'chatgpt')
        self.assertEqual((e['host'], e['n']), ('graphene', 3))
        self.assertEqual(self.req('GET', '/chats/api/index', headers={'If-None-Match': headers['ETag']})[0], 304)
        delta = json.loads(self.req('GET', f'/chats/api/index?since={e["mtime"] - 1}')[2])
        self.assertTrue(delta['delta'])
        self.assertIn(e['id'], [x['id'] for x in delta['entries']])

    def test_content_upstream_first_then_fallback(self):
        cid = '6b0d55bc-5480-83ec-9d0e-12bafd863631'
        status, headers, body = self.req('GET', f'/chats/api/c/{cid}')
        self.assertEqual((status, headers['X-Chat-Host']), (200, 'graphene'))
        self.assertIn(b'More', body)
        self.assertTrue(headers['Content-Type'].startswith('text/plain'))
        self.assertEqual(self.req('GET', f'/chats/api/c/{cid}', headers={'If-None-Match': headers['ETag']})[0], 304)
        up = self.svc.upstreams[0]
        saved, up.url = up.url, 'http://127.0.0.1:9'  # upstream offline
        try:
            status, headers, body = self.req('GET', f'/chats/api/c/{cid}')
            self.assertEqual((status, headers['X-Chat-Host'], headers['X-Chat-Stale']), (200, 'plutonium', '1'))
            self.assertFalse(up.up)  # marked down: later requests skip it immediately
            t = time.time()
            self.req('GET', f'/chats/api/c/{cid}')
            self.assertLess(time.time() - t, 0.5)
        finally:
            up.url, up.down_until = saved, 0

    def test_refresh_is_on_demand(self):
        tmp = Path(self.tmp.name)
        up_cfg = acv.load_config(str(tmp / 'none.json'))
        up_cfg.update(docs=tmp / 'up', www=tmp / 'www', cache=tmp / 'upcache', host='graphene')
        (tmp / 'up' / 'claude' / 'new chat.md').write_text('# New chat\n\nhello\n')
        acv.build_mirror(up_cfg, acv.Indexer(up_cfg))
        try:
            self.svc.upstream_at = 0  # as if the last check is older than UPSTREAM_TTL
            self.svc.upstreams[0].last_modified = None  # same-second rebuild would fool If-Modified-Since
            self.assertEqual(json.loads(self.req('GET', '/chats/api/index')[2])['count'], 4)
        finally:
            (tmp / 'up' / 'claude' / 'new chat.md').unlink()
            acv.build_mirror(up_cfg, acv.Indexer(up_cfg))
            self.svc.upstream_at = 0
            self.svc.upstreams[0].last_modified = None
            self.req('GET', '/chats/api/health')

    def test_write_api_guards(self):
        body = json.dumps({'device': 'dev-test', 'changes': [{'c': 'conv-0001', 'f': 'pos', 'v': {'m': 1}, 't': 5}]})
        json_h = {'Content-Type': 'application/json'}
        self.assertEqual(self.req('POST', '/chats/api/state', body, json_h)[0], 403)  # no Origin
        self.assertEqual(self.req('POST', '/chats/api/state', body, {**json_h, 'Origin': 'https://evil.example'})[0], 403)
        self.assertEqual(self.req('POST', '/chats/api/state', body, {**json_h, 'Origin': self.ORIGIN, 'Sec-Fetch-Site': 'cross-site'})[0], 403)
        self.assertEqual(self.req('POST', '/chats/api/state', body, {'Content-Type': 'text/plain', 'Origin': self.ORIGIN})[0], 415)
        self.assertEqual(self.req('POST', '/chats/api/state', body, {**json_h, 'Origin': self.ORIGIN}, auth=False)[0], 403)
        status, _, data = self.req('POST', '/chats/api/state', body, {**json_h, 'Origin': self.ORIGIN})
        self.assertEqual((status, json.loads(data)['applied']), (200, 1))
        rows = json.loads(self.req('GET', '/chats/api/state?since=0')[2])['rows']
        self.assertEqual(rows[0]['v'], {'m': 1})

    def test_swipe_uses_browser_registry_name_for_new_decisions(self):
        swipe = self.svc.cfg['swipe']
        swipe.mkdir(exist_ok=True)
        (swipe / 'pending.jsonl').write_text('{"id":"example","question":"Which?","a":"A","b":"B"}\n')
        card = json.loads(self.req('GET', '/swipe/api/deck')[2])['cards'][0]
        browser = 'bf5effc9-78e4-46ab-8487-359101b380ad'
        self.svc.devices.set_name(browser, 'Reading tablet', 'test-agent', int(time.time()))
        event = {'id': 'named-vote', 'device': 'legacy-phone', 'op': 'vote', 'seen': 0,
                 'snapshot': card, 'rev': card['rev'], 'option': 'a', 'time': '2026-12-08T09:42:00+08:00'}
        status, _, body = self.req('POST', '/swipe/api/events', json.dumps({
            'device_name': 'Wrong name', 'events': [event],
        }), {'Origin': self.ORIGIN, 'Content-Type': 'application/json', 'Cookie': f'personal-apps-device={browser}'})
        self.assertEqual(status, 200)
        accepted = json.loads(body)['events'][-1]
        self.assertEqual((accepted['device'], accepted['browser_device_id'], accepted['device_name']),
                         ('legacy-phone', browser, 'Reading tablet'))

    def test_access_journal_records_chat_reads(self):
        device_id = '12345678-1234-1234-1234-123456789abc'
        self.svc.devices.set_name(device_id, 'Laptop', 'test-agent', int(time.time()))
        status, _, _ = self.req('GET', '/chats/api/c/6b0d55bc-5480-83ec-9d0e-12bafd863631',
                                headers={'Cookie': f'personal-apps-device={device_id}'})
        self.assertEqual(status, 200)
        path = next((Path(self.tmp.name) / 'chats').glob('access-*.jsonl'))
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        row = next((row for row in reversed(rows) if row['route'].startswith('/chats/api/c/')), None)
        self.assertIsNotNone(row, rows)
        self.assertEqual((row['chat_id'], row['status'], row['device_name']),
                         ('6b0d55bc-5480-83ec-9d0e-12bafd863631', 200, 'Laptop'))
        self.assertIn('serving_host', row)
        self.assertIs(row['stale'], False)


if __name__ == '__main__':
    unittest.main()
