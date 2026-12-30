"""Flows: start command palette entries from a phone or laptop, on Plutonium or Graphene.

The commands are ~/code/scripts/rofi/rofi-commands.tsv, run by `flow` in the same folder. Without this server, each
laptop still runs them with `flow run`. Here:
- Plutonium's jobs run as child processes of this server.
- Graphene's jobs wait until its `flow work` service asks for them. It keeps this server from needing a login there,
  and lets jobs wait while Graphene is asleep.
Each job is one JSON file and one log in the cache. Only entries in the registry can run.
"""
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
from pathlib import Path

HOSTS = ('plutonium', 'graphene')
HERE = 'plutonium'  # where this server runs
ACTIVE = ('queued', 'sent', 'running')
JOB_ID = re.compile(r'[0-9a-f]{12}')
POLL = 50  # s: how long Graphene's request for work is held open
KEEP = 14 * 86400  # s
CHOICES_TTL = 15 * 60  # s: listing meetings takes about 30 s
TAIL = 20_000  # characters of a log to show


class FlowError(Exception):
    """The message is for the reader."""


def reason(stderr: str) -> str:
    """The line in which a script says what went wrong and what to do."""
    lines = [line.strip() for line in stderr.splitlines() if line.strip()]
    return next((line[1:].strip() for line in reversed(lines) if line.startswith('🔴')), lines[-1][:300] if lines else 'It failed without saying why')


class FlowStore:
    def __init__(self, cfg: dict, notify=lambda job: None):
        settings = cfg.get('flows') or {}
        self.scripts = Path(settings.get('scripts', '~/code/scripts')).expanduser()
        self.uv = settings.get('uv') or 'uv'
        self.dir = Path(cfg['cache']) / 'flows'
        self.notify = notify
        self.changed = threading.Condition()
        self.listing = threading.Lock()  # One listing at a time: each opens an SSH session on the phone
        self.saved: dict[str, tuple[float, object]] = {}
        self.polls: dict[str, int] = {}
        self.seen: dict[str, float] = {}
        self.jobs: dict[str, dict] = {}
        for path in self.dir.glob('*.json'):
            job = json.loads(path.read_text(encoding='utf-8'))
            if job['created'] < time.time() - KEEP and job['status'] not in ACTIVE:
                path.unlink()
                self.log_path(job).unlink(missing_ok=True)
                continue
            self.jobs[job['id']] = job
            if job['host'] == HERE and job['status'] in ACTIVE:
                self.finish(job, 'interrupted')  # It ended with the server that ran it

    # ------------------------------------------------------------ scripts

    def start(self, name: str, *args: str, **options) -> subprocess.Popen:
        # A scheduled task has no HOME, and nobody to answer a question.
        return subprocess.Popen([self.uv, 'run', '--quiet', '--script', str(self.scripts / name), *args], stdin=subprocess.DEVNULL,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0,
                                env=os.environ | {'HOME': str(Path.home()), 'PYTHONUTF8': '1'}, **options)

    def output(self, name: str, *args: str, timeout=180) -> str:
        process = self.start(name, *args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8')
        try:
            out, err = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise FlowError(f'{name} took more than {timeout // 60} minutes') from None
        if process.returncode:
            raise FlowError(reason(err))
        return out

    def commands(self) -> list[dict]:
        """What each machine can run here. Terminal entries for one machine need its screen or keyboard.
        Reads the registry itself, since starting `flow ls` for each visit takes seconds. Its first lines name the columns."""
        rows = []
        for line in (self.scripts / 'rofi/rofi-commands.tsv').read_text(encoding='utf-8').splitlines():
            fields = line.split('\t')
            if line.startswith('#') or len(fields) < 6:
                continue
            label, mode, _, _, ident, host, inputs = (fields + [''])[:7]
            if host == '*' or host in HOSTS and mode != 'terminal':
                rows.append({'id': ident, 'label': label, 'inputs': [i for i in inputs.split(',') if i], 'hosts': list(HOSTS) if host == '*' else [host]})
        return rows

    def cached(self, key: str, ttl: float, make):
        """(when, value), made again once it is older than `ttl`."""
        with self.listing:
            if key not in self.saved or time.time() - self.saved[key][0] > ttl:
                self.saved[key] = time.time(), make()
            return self.saved[key]

    def recordings(self, refresh: bool) -> dict:
        at, items = self.cached('recordings', 0 if refresh else CHOICES_TTL, lambda: json.loads(self.output('phonerecordings', '--list', '--format', 'json')))
        return {'at': int(at * 1000), 'items': items}

    def suggestion(self, path: str) -> dict:
        if path not in [row['path'] for row in self.recordings(False)['items']]:
            raise FlowError('That recording is no longer on the phone')
        return {'title': self.cached(f'suggest:{path}', KEEP, lambda: self.output('phonerecordings', path, '--suggest').strip())[1]}

    def choices(self, ident: str, refresh: bool) -> list:
        if not any(row['id'] == ident for row in self.commands()):
            raise FlowError('No such flow')
        return self.cached(f'choices:{ident}', 0 if refresh else CHOICES_TTL, lambda: json.loads(self.output('flow', 'choices', ident)))[1]

    # ------------------------------------------------------------ jobs

    def log_path(self, job: dict) -> Path:
        return self.dir / f'{job["id"]}.log'

    def save(self, job: dict):
        self.dir.mkdir(parents=True, exist_ok=True)
        path = self.dir / f'{job["id"]}.json'
        temp = path.with_suffix('.tmp')
        temp.write_text(json.dumps(job, ensure_ascii=False), encoding='utf-8')
        temp.replace(path)

    def finish(self, job: dict, status: str, code: int | None = None):
        with self.changed:
            job.update(status=status, code=code, ended=time.time())
            self.save(job)
            self.saved = {key: value for key, value in self.saved.items() if key.startswith('suggest:')}  # The job may have changed the lists
        if status in ('done', 'failed', 'interrupted'):
            threading.Thread(target=self.notify, args=(dict(job),), daemon=True).start()

    def submit(self, ident, args, host, title='') -> dict:
        row = next((row for row in self.commands() if row['id'] == ident), None)
        if not row or host not in row['hosts']:
            raise FlowError(f'{ident} does not run on {host}')
        if not isinstance(args, list) or len(args) > 20 or not all(isinstance(a, str) and len(a) <= 4000 for a in args):
            raise FlowError('Expected up to 20 short text arguments')
        if any(ord(c) < 32 or ord(c) == 127 for a in args for c in a):
            raise FlowError('Remove line breaks from what you typed')
        with self.changed:
            if any(j['status'] in ACTIVE and (j['flow'], j['args'], j['host']) == (ident, args, host) for j in self.jobs.values()):
                raise FlowError('That is already running or waiting')  # A double tap must not pay for two transcripts
            job = {'id': secrets.token_hex(6), 'flow': ident, 'label': row['label'], 'title': str(title)[:200], 'args': args, 'host': host,
                   'status': 'running' if host == HERE else 'queued', 'created': time.time(), 'started': time.time() if host == HERE else None}
            self.jobs[job['id']] = job
            self.save(job)
            self.log_path(job).write_text('', encoding='utf-8')
            self.changed.notify_all()
        if host == HERE:
            threading.Thread(target=self.run_here, args=(job,), daemon=True).start()
        return self.public(job)

    def run_here(self, job: dict):
        try:
            with self.log_path(job).open('wb') as log:
                code = self.start('flow', 'run', job['flow'], '--', *job['args'], stdout=log, stderr=subprocess.STDOUT).wait()
        except OSError as error:
            self.log_path(job).write_text(f'🔴 Could not start: {error}', encoding='utf-8')
            code = 1
        self.finish(job, 'failed' if code else 'done', code)

    def cancel(self, ident: str) -> dict:
        job = self.jobs.get(ident)
        with self.changed:
            if not job or job['status'] != 'queued':
                raise FlowError('It has already started')
            job['status'] = 'cancelling'
        self.finish(job, 'cancelled')
        return self.public(job)

    def next(self, host: str) -> dict | None:
        """The next job for a worker, waiting up to POLL seconds. A worker runs one job at a time, so when it asks for
        another, one it was given but never started goes back in the queue, and one it never finished was cut short."""
        with self.changed:
            turn = self.polls[host] = self.polls.get(host, 0) + 1  # A newer request ends older ones, whose connection may be dead
            self.seen[host] = time.time()
            self.changed.notify_all()
            stale = [j for j in self.jobs.values() if j['host'] == host and j['status'] in ('sent', 'running')]
            for job in stale:
                if job['status'] == 'sent':
                    job['status'] = 'queued'
        for job in stale:
            if job['status'] == 'running':
                self.finish(job, 'interrupted')
        end = time.time() + POLL
        with self.changed:
            while turn == self.polls[host] and time.time() < end:
                job = min((j for j in self.jobs.values() if j['host'] == host and j['status'] == 'queued'), key=lambda j: j['created'], default=None)
                if job:
                    job['status'] = 'sent'
                    self.save(job)
                    return {'id': job['id'], 'flow': job['flow'], 'args': job['args']}
                self.changed.wait(end - time.time())
            self.seen[host] = time.time()
        return None

    def update(self, host: str, body: dict):
        job = self.jobs.get(body.get('id'))
        if not job or job['host'] != host or job['status'] not in ('sent', 'running'):
            raise FlowError('No such running job')
        self.seen[host] = time.time()
        self.log_path(job).write_text(str(body.get('log', ''))[-TAIL:], encoding='utf-8')
        if isinstance(body.get('code'), int):
            self.finish(job, 'failed' if body['code'] else 'done', body['code'])
        elif job['status'] == 'sent':
            with self.changed:
                job.update(status='running', started=time.time())
                self.save(job)

    # ------------------------------------------------------------ what the page shows

    def public(self, job: dict) -> dict:
        ms = lambda key: int(job[key] * 1000) if job.get(key) else None
        return {k: job.get(k) for k in ('id', 'flow', 'label', 'title', 'host', 'code')} | {
            'status': 'queued' if job['status'] == 'sent' else job['status'], 'created': ms('created'), 'started': ms('started'), 'ended': ms('ended')}

    def log(self, ident: str) -> dict:
        job = self.jobs.get(ident)
        if not job:
            raise FlowError('That job is gone. Jobs are kept for 14 days')
        text = self.log_path(job).read_text(encoding='utf-8', errors='replace') if self.log_path(job).exists() else ''
        return self.public(job) | {'log': text[-TAIL:]}

    def state(self) -> dict:
        now = time.time()
        hosts = {HERE: {'online': True}} | {
            host: {'online': now - self.seen.get(host, 0) < POLL + 15, 'seen': int(self.seen[host] * 1000) if host in self.seen else None}
            for host in HOSTS if host != HERE}
        jobs = sorted(self.jobs.values(), key=lambda job: -job['created'])[:40]
        return {'now': int(now * 1000), 'hosts': hosts, 'commands': self.commands(), 'jobs': [self.public(job) for job in jobs]}


def notifier(todo):
    """Sends a finished job to the devices that accept TODO's notifications, honoring its lock-screen setting."""
    def notify(job: dict):
        subs = list(todo.subscriptions().values()) if todo else []
        if not subs:
            return
        outcome = {'done': 'Done', 'failed': 'Failed', 'interrupted': 'Cut short'}[job['status']]
        private = todo.store.prefs.get('discreet', True)
        payload = {'title': 'Flows' if private else f'{outcome}: {job["title"] or job["label"]}', 'body': outcome if private else f'On {job["host"].capitalize()}',
                   'url': f'/flows/#job={job["id"]}', 'tag': f'flow-{job["id"]}', 'type': 'flow'}
        result = todo.push_script('send', stdin=json.dumps({'vapid': todo.vapid(), 'subject': 'mailto:todo@localhost', 'payload': payload, 'subscriptions': subs}), timeout=90)
        if result.returncode:
            print('flows push', result.stderr[-300:], file=sys.stderr, flush=True)
    return notify


def route(handler, store: FlowStore, method: str, path: str, query: dict, body: dict | None = None):
    """/flows/api/…. acv.py has already checked who is asking, and that a browser's request came from this site."""
    name = path.removeprefix('/flows/api/')
    ident = query.get('id', [''])[0]
    refresh = 'refresh' in query
    try:
        if name.startswith('agent/'):
            host = handler.headers.get('X-Flow-Host', '')
            # A browser can't send this header from another site without a preflight, which this server never answers.
            if host not in HOSTS or host == HERE or handler.headers.get('Origin') or handler.headers.get('Sec-Fetch-Site') not in (None, 'none'):
                return handler.deny(403, 'agent routes need X-Flow-Host and no browser origin')
            if (method, name) == ('GET', 'agent/next'):
                return handler.json({'job': store.next(host)})
            if (method, name) == ('POST', 'agent/update'):
                store.update(host, body)
                return handler.json({'ok': True})
        elif method == 'GET':
            if name == 'state':
                return handler.json(store.state())
            if name == 'recordings':
                return handler.json(store.recordings(refresh))
            if name == 'suggest':
                return handler.json(store.suggestion(query.get('path', [''])[0]))
            if name == 'choices':
                return handler.json(store.choices(ident, refresh))
            if name == 'job':
                return handler.json(store.log(ident))
        elif name == 'run':
            return handler.json(store.submit(body.get('flow'), body.get('args', []), body.get('host'), body.get('title') or ''))
        elif name == 'cancel':
            return handler.json(store.cancel(body.get('id')))
    except FlowError as error:
        return handler.deny(409, str(error))
    return handler.deny(404, 'not found')
