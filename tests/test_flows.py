"""Tests for flow_store.py: what may run, jobs here and on Graphene, and the HTTP rules. The scripts are stand-ins."""
import http.client
import http.server
import json
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import acv  # noqa: E402
import flow_store as fs  # noqa: E402

ROWS = '# Label\tmode\nLegacy\tterminal\t~\tls\n' + ''.join(f'{i.title()}\t{m}\t~\t{i} $argv\t{i}\t{h}\n' for i, h, m in (
    ('both', '*', 'terminal'), ('mic', 'graphene', 'background'), ('record', 'graphene', 'terminal'), ('fail', '*', 'result')))


class FakeStore(fs.FlowStore):
    """Runs a small Python program in place of `uv run --script flow …`."""
    def start(self, name, *args, **options):
        if name == 'phonerecordings':
            code = 'import sys; print("Reading…", file=sys.stderr); print("🔴 The phone is offline.", file=sys.stderr); sys.exit(1)'
        else:
            code = f'import sys; print({list(args)!r}); sys.exit({int("fail" in args)})'
        return subprocess.Popen([sys.executable, '-X', 'utf8', '-c', code], stdin=subprocess.DEVNULL, **options)


class FlowTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / 'scripts/rofi').mkdir(parents=True)
        (self.root / 'scripts/rofi/rofi-commands.tsv').write_text(ROWS)
        self.cfg = {'cache': self.root / 'cache', 'flows': {'scripts': str(self.root / 'scripts')}}
        self.told = []
        self.store = FakeStore(self.cfg, self.told.append)

    def wait(self, ident, *statuses):
        for _ in range(100):
            if self.store.jobs[ident]['status'] in statuses:
                return self.store.log(ident)
            time.sleep(0.05)
        self.fail(f'still {self.store.jobs[ident]["status"]}')

    def test_only_listed_commands_run_and_only_where_they_can(self):
        self.assertEqual({c['id']: c['hosts'] for c in self.store.commands()},
                         {'both': ['plutonium', 'graphene'], 'mic': ['graphene'], 'fail': ['plutonium', 'graphene']})
        for flow, args, host in (('mic', [], 'plutonium'), ('record', [], 'graphene'), ('rm', [], 'plutonium'), ('both', [], 'elsewhere'),
                                 ('both', 'x', 'plutonium'), ('both', [1], 'plutonium'), ('both', ['a\nb'], 'plutonium')):
            with self.assertRaises(fs.FlowError, msg=(flow, args, host)):
                self.store.submit(flow, args, host)
        self.assertEqual(self.store.jobs, {})

    def test_runs_here_and_reports_the_outcome(self):
        done = self.wait(self.store.submit('both', ["it's; $(x)", '--title=தமிழ்'], 'plutonium', 'Demo')['id'], 'done')
        self.assertIn("""['run', 'both', '--', "it's; $(x)", '--title=தமிழ்']""", done['log'])
        self.assertEqual(self.wait(self.store.submit('fail', [], 'plutonium')['id'], 'failed')['code'], 1)
        time.sleep(0.1)
        self.assertEqual([job['status'] for job in self.told], ['done', 'failed'])

    def test_a_double_tap_starts_one_job(self):
        self.store.submit('both', ['x'], 'graphene')
        with self.assertRaises(fs.FlowError):
            self.store.submit('both', ['x'], 'graphene')
        self.store.submit('both', ['y'], 'graphene')

    def test_graphene_takes_jobs_in_order_and_survives_dropped_connections(self):
        first, second = (self.store.submit('both', [x], 'graphene')['id'] for x in 'ab')
        self.assertEqual(self.store.next('graphene')['id'], first)
        self.assertEqual(self.store.next('graphene')['id'], first)  # It never started: the answer was lost
        self.store.update('graphene', {'id': first, 'log': 'half'})
        self.assertEqual(self.store.jobs[first]['status'], 'running')
        self.assertEqual(self.store.next('graphene')['id'], second)  # Asking again means the first was cut short
        self.assertEqual((self.store.jobs[first]['status'], self.store.log(first)['log']), ('interrupted', 'half'))
        self.store.update('graphene', {'id': second, 'log': 'all', 'code': 0})
        self.assertEqual(self.store.jobs[second]['status'], 'done')
        with self.assertRaises(fs.FlowError):
            self.store.update('graphene', {'id': second, 'log': 'late', 'code': 1})

    def test_a_waiting_worker_gets_a_new_job_at_once_and_an_older_request_gets_none(self):
        answers = {}
        ask = lambda name: threading.Thread(target=lambda: answers.update({name: self.store.next('graphene')}), daemon=True)
        old, new = ask('old'), ask('new')
        old.start(), time.sleep(0.2), new.start(), old.join(5), time.sleep(0.2)
        self.assertEqual(answers, {'old': None})
        self.assertTrue(self.store.state()['hosts']['graphene']['online'])
        ident = self.store.submit('mic', [], 'graphene')['id']
        new.join(5)
        self.assertEqual(answers['new']['id'], ident)

    def test_only_a_waiting_job_can_be_cancelled(self):
        ident = self.store.submit('mic', [], 'graphene')['id']
        self.assertEqual(self.store.cancel(ident)['status'], 'cancelled')
        ident = self.store.submit('mic', [], 'graphene')['id']
        self.store.next('graphene')
        with self.assertRaises(fs.FlowError):
            self.store.cancel(ident)

    def test_a_restart_keeps_waiting_jobs_and_closes_ones_that_ran_here(self):
        waiting = self.store.submit('mic', [], 'graphene')['id']
        here = self.store.submit('both', [], 'plutonium')['id']
        self.wait(here, 'done')
        self.store.jobs[here]['status'] = 'running'
        self.store.save(self.store.jobs[here])
        again = FakeStore(self.cfg)
        self.assertEqual((again.jobs[waiting]['status'], again.jobs[here]['status']), ('queued', 'interrupted'))

    def test_a_failure_says_why(self):
        with self.assertRaisesRegex(fs.FlowError, '^The phone is offline.$'):
            self.store.recordings(True)

    def test_http_rules(self):
        cfg = acv.load_config(str(self.root / 'none.json')) | self.cfg | {
            'host': 'test', 'docs': self.root / 'docs', 'db': self.root / 'state.sqlite', 'swipe': self.root / 'swipe', 'chats_data': None,
            'users': ['me@example.com'], 'origin': 'https://p.example:8443', 'home_origin': 'https://p.example', 'todo': {'enabled': False}, 'phone': {'host': ''}}
        svc = acv.Service(cfg)
        svc.flows = self.store
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), acv.make_handler(svc))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(svc.store.db.close), self.addCleanup(server.server_close), self.addCleanup(server.shutdown)

        def req(method, path, body=None, **headers):
            headers = {'Host': 'p.example:8443', 'Tailscale-User-Login': 'me@example.com', 'Content-Type': 'application/json', **headers}
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port, timeout=10)
            conn.request(method, path, json.dumps(body) if body is not None else None, {k: v for k, v in headers.items() if v})
            reply = conn.getresponse()
            data = reply.read()
            conn.close()
            return reply.status, data
        job, same = {'flow': 'mic', 'args': [], 'host': 'graphene'}, {'Origin': 'https://p.example:8443'}
        self.assertEqual(req('GET', '/flows/')[0], 200)
        self.assertEqual(req('GET', '/flows/api/state')[0], 200)
        self.assertEqual(req('GET', '/flows/api/state', **{'Tailscale-User-Login': 'other@example.com'})[0], 403)
        self.assertEqual(req('GET', '/flows/api/state', Host='p.example')[0], 404)
        for headers in ({}, {'Origin': 'https://evil.example'}, same | {'Sec-Fetch-Site': 'cross-site'}):  # Only the page itself may start a job
            self.assertEqual(req('POST', '/flows/api/run', job, **headers)[0], 403)
        self.assertEqual(req('POST', '/flows/api/run', None, **same, **{'Tailscale-User-Login': ''})[0], 403)
        self.assertEqual(req('POST', '/flows/api/run', None, **same, **{'Content-Type': 'text/plain'})[0], 400)
        self.assertEqual(req('POST', '/flows/api/run', {'flow': 'rm'}, **same)[0], 409)
        self.assertEqual(self.store.jobs, {})
        self.assertEqual(req('POST', '/flows/api/run', job, **same)[0], 200)
        worker = {'X-Flow-Host': 'graphene'}
        self.assertEqual(req('GET', '/flows/api/agent/next')[0], 403)
        self.assertEqual(req('GET', '/flows/api/agent/next', **worker, **same)[0], 403)
        self.assertEqual(req('GET', '/flows/api/agent/next', **{'X-Flow-Host': 'plutonium'})[0], 403)
        given = json.loads(req('GET', '/flows/api/agent/next', **worker)[1])['job']
        self.assertEqual(req('POST', '/flows/api/agent/update', {'id': given['id'], 'log': 'ok', 'code': 0}, **worker)[0], 200)
        self.assertIn(b'"status":"done"', req('GET', '/flows/api/job?id=' + given['id'])[1])


if __name__ == '__main__':
    unittest.main()
