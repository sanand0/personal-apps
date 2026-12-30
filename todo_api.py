"""TODO's HTTP API, scheduler, Web Push delivery and Swipe link, mounted by acv.py under /todo/.

Browser routes (same-origin JSON, like Swipe):
  GET  /todo/api/state                 parsed tasks, conflicts, habits, lists, notifications (ETag = file revision)
  POST /todo/api/ops     {ops:[...]}   idempotent operations; one result per op
  GET  /todo/api/history?task=ID       journal rows for a task
  GET  /todo/api/search?q=words        the archive (current tasks are searched in the browser)
  GET  /todo/api/push/key              VAPID public key
  POST /todo/api/push/subscribe        {subscription, name}
  POST /todo/api/push/unsubscribe      {endpoint}
  POST /todo/api/push/test
  POST /todo/api/usage   {events:[...]} UI usage events, kept beside the journal on Plutonium (todo/usage.js)

Agent routes (non-browser: header X-Todo-Agent, no Origin): see todo/AGENTS.md.
"""
import datetime as dt
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path

import todo_md as md
from todo_store import Conflict, ReadOnly, TodoStore, iso, new_id, now

BASE = Path(__file__).resolve().parent
AGENT_OPS = {'add', 'edit', 'schedule', 'deadline', 'state', 'move'}
AGENT_RE = re.compile(r'[A-Za-z][\w-]{0,30}')


class TodoService:
    def __init__(self, cfg, swipe=None):
        self.cfg = cfg
        self.store = TodoStore(cfg)
        self.swipe = swipe
        self.private = self.store.private
        self.private.mkdir(parents=True, exist_ok=True)
        self.push_lock = threading.Lock()
        self.store.listeners.append(self.on_rows)
        self.results = self.store.root / 'results'
        self.results.mkdir(exist_ok=True)
        self.base_url = cfg.get('origin', '').rstrip('/') + '/todo/'
        self.home_url = cfg.get('home_origin', '').rstrip('/')
        self.queue = []
        self.queue_event = threading.Event()
        self.usage_lock = threading.Lock()
        self.usage_seen = set()  # (session, n) already written, so a beacon that repeats a fetch is not counted twice

    # ------------------------------------------------------------ background work

    def start(self):
        threading.Thread(target=self.scheduler, daemon=True, name='todo-scheduler').start()
        threading.Thread(target=self.sender, daemon=True, name='todo-push').start()

    def scheduler(self):
        """Server-side reminders: browsers' timers do not run with the app closed."""
        while True:
            try:
                self.store.refresh()
                self.store.due_notifications()
                self.check_cards()
            except Exception as error:  # keep the loop alive; the next tick retries
                print(iso(), 'todo scheduler', repr(error), flush=True)
            time.sleep(30)

    def on_rows(self, rows):
        for row in rows:
            if row.get('kind') == 'notify':
                self.queue.append(row)
                self.queue_event.set()

    def sender(self):
        while True:
            self.queue_event.wait(60)
            self.queue_event.clear()
            while self.queue:
                row = self.queue.pop(0)
                try:
                    self.deliver(row)
                except Exception as error:
                    print(iso(), 'todo push', repr(error), flush=True)

    # ------------------------------------------------------------ Web Push

    def subscriptions(self):
        try:
            return json.loads((self.private / 'push.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return {}

    def save_subscriptions(self, subs):
        path = self.private / 'push.json'
        temp = path.with_suffix('.tmp')
        temp.write_text(json.dumps(subs, indent=1), encoding='utf-8')
        os.replace(temp, path)

    def push_script(self, *args, stdin=None, timeout=60):
        uv = self.cfg.get('uv') or shutil.which('uv') or str(Path.home() / '.local/bin/uv.exe')
        return subprocess.run([uv, 'run', '--script', str(BASE / 'todo_push.py'), *args], input=stdin,
                              capture_output=True, text=True, timeout=timeout, encoding='utf-8')

    def vapid(self):
        path = self.private / 'vapid.json'
        if not path.exists():
            with self.push_lock:
                if not path.exists():
                    result = self.push_script('keys', str(path), timeout=180)
                    if result.returncode:
                        raise OSError('VAPID key generation failed: ' + result.stderr[-400:])
        return json.loads(path.read_text(encoding='utf-8'))

    def deliver(self, row):
        subs = self.subscriptions()
        if not subs:
            return
        prefs = self.store.prefs
        kind = row.get('type')
        if kind in ('reminder',) and not prefs.get('reminders', True):
            return
        if kind == 'agent' and not prefs.get('agents', True):
            return
        body = row['body'] if not prefs.get('discreet', True) else {
            'reminder': 'You have a reminder', 'deadline': 'A deadline needs attention',
            'agent': 'An agent run finished', 'blocked': 'An agent needs your attention',
            'conflict': 'TODO needs attention', 'test': 'Test notification'}.get(kind, 'TODO update')
        payload = {'title': row['title'] if not prefs.get('discreet', True) or kind == 'test' else 'TODO',
                   'body': body, 'url': '/todo/' + (row.get('url') or ''), 'tag': row['key'][:60],
                   'task': row.get('task'), 'type': kind, 'actions': row.get('actions', [])}
        vapid = self.vapid()
        job = {'vapid': vapid, 'subject': 'mailto:todo@localhost', 'payload': payload,
               'subscriptions': list(subs.values())}
        result = self.push_script('send', stdin=json.dumps(job), timeout=90)
        outcome = []
        try:
            outcome = json.loads(result.stdout or '[]')
        except ValueError:
            pass
        gone = [o['endpoint'] for o in outcome if o.get('status') in (404, 410)]
        if gone:
            self.save_subscriptions({k: v for k, v in subs.items() if v['endpoint'] not in gone})
        self.store.append([{'kind': 'delivery', 'key': row['key'],
                            'results': [{'status': o.get('status'), 'name': o.get('name')} for o in outcome],
                            'error': result.stderr[-300:] if result.returncode else ''}])

    # ------------------------------------------------------------ Swipe cards

    def card(self, data, agent):
        """A consequential judgment call becomes a validated Swipe card linked to its task and revision."""
        if not self.swipe:
            raise ValueError('Swipe unavailable')
        store = self.store
        with store.lock:
            store.refresh()
            item = store.locate(store.doc, data.get('task') or {})
            if not item.id:
                raise ValueError('claim or touch the task first so it has an ID')
            question = (data.get('question') or '').strip()
            a, b = (data.get('a') or '').strip(), (data.get('b') or '').strip()
            if not (question and a and b):
                raise ValueError('question, a and b required')
            cid = f"todo-{item.id}-{data.get('kind', 'decide')}"[:80]
            if cid in store.cards:
                return {'card': cid, 'status': 'exists'}
            link = f'{self.base_url}#/t/{item.id}'
            context = (data.get('context') or '').strip()
            card = {'id': cid, 'category': 'TODO', 'question': question, 'a': a, 'b': b,
                    'context': (context + '\n\n' if context else '') + f'Task: [{md.strip_id(item.text)[:120]}]({link})',
                    'sources': [link], 'tags': ['todo', agent.lower()]}
            import swipe_store
            swipe_store.card_fields(card)  # validate before writing
            pending = Path(self.swipe.root) / 'pending.jsonl'
            raw = pending.read_bytes() if pending.exists() else b''
            swipe_store.parse_deck(raw)
            line = json.dumps(card, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
            temp = pending.with_name('~pending-todo.tmp')
            temp.write_bytes(raw + line)
            swipe_store.parse_deck(temp.read_bytes())
            if (pending.read_bytes() if pending.exists() else b'') != raw:
                temp.unlink()
                raise Conflict('pending.jsonl changed; retry')
            os.replace(temp, pending)
            store.append([{'kind': 'card', 'card': cid, 'task': item.id, 'fp': item.fp, 'rev': store.rev,
                           'agent': agent, 'kind_': data.get('kind', 'decide'), 'a': a, 'b': b,
                           'on_a': data.get('on_a'), 'on_b': data.get('on_b'), 'status': 'pending'}])
            return {'card': cid, 'status': 'created'}

    def check_cards(self):
        """Apply effective Swipe decisions to their tasks once, refusing stale task versions."""
        if not self.swipe or not self.store.cards:
            return
        pending = [c for c in self.store.cards.values() if c.get('status') == 'pending']
        if not pending:
            return
        try:
            with self.swipe.lock:
                self.swipe.load_journal()
                rows = list(self.swipe.rows)
        except Exception:
            return
        effective = {}
        undone = {r['target'] for r in rows if r.get('op') == 'undo'}
        for r in rows:
            if r.get('id') in undone or r.get('op') not in ('vote', 'skip', 'undecide', 'comment'):
                continue
            if r['op'] == 'comment':
                effective.setdefault(r['card'], {})['comment'] = r.get('comment')
            else:
                effective.setdefault(r['card'], {})['choice'] = r.get('option') if r['op'] == 'vote' else r['op']
                effective[r['card']]['time'] = r.get('time')
        store = self.store
        for card in pending:
            decision = effective.get(card['card'], {})
            choice = decision.get('choice')
            if choice not in ('a', 'b', 'skip'):
                continue
            # Give a change of mind a minute to arrive before acting.
            if decision.get('time') and (now() - dt.datetime.fromisoformat(decision['time'])).total_seconds() < 60:
                continue
            with store.lock:
                store.refresh()
                found = store.doc.by_id(card['task'])
                row = {'kind': 'card', 'card': card['card'], 'choice': choice, 'comment': decision.get('comment')}
                if not found:
                    row['status'] = 'stale'
                    row['note'] = 'Task no longer exists'
                elif found[0].fp != card['fp'] and card.get('kind_') == 'delegate':
                    row['status'] = 'stale'
                    row['note'] = 'Task changed after the card was made; not resuming'
                else:
                    row['status'] = 'decided'
                    action = card.get('on_a') if choice == 'a' else card.get('on_b') if choice == 'b' else None
                    if action and action.get('delegate'):
                        result = store.apply_one({'id': f"card-{card['card']}-{choice}", 'type': 'delegate',
                                                  'agent': action['delegate'], 'task': {'id': card['task']}},
                                                 'swipe', 'swipe')
                        row['applied'] = result['status']
                store.append([row])
                if row['status'] == 'stale':
                    store.notify(f"card-stale:{card['card']}", 'Decision not applied', row['note'],
                                 f"#/t/{card['task']}", 'blocked', card['task'])

    # ------------------------------------------------------------ agent results

    def save_result(self, run, markdown):
        path = self.results / f'{run}.md'
        temp = path.with_suffix('.tmp')
        temp.write_text(markdown, encoding='utf-8')
        os.replace(temp, path)
        rel = path.relative_to(Path.home()).as_posix() if path.is_relative_to(Path.home()) else path.as_posix()
        return f'{self.home_url}/view?f=/~/{rel}'


    # ------------------------------------------------------------ usage

    def record_usage(self, events, device):
        """Append UI usage events to usage-YYYY-MM.jsonl beside the journal: Plutonium only, never Dropbox."""
        if not isinstance(events, list) or len(events) > 500:
            raise ValueError('expected up to 500 events')
        lines = []
        with self.usage_lock:
            for event in events:
                if not isinstance(event, dict) or not isinstance(event.get('e'), str):
                    continue
                key = (str(event.get('s', '')), event.get('n'))
                if key in self.usage_seen:
                    continue
                line = json.dumps({**event, 'device': device, 'got': iso()}, ensure_ascii=False, separators=(',', ':'))
                if len(line) <= 4000:
                    self.usage_seen.add(key)
                    lines.append(line + '\n')
            if len(self.usage_seen) > 50000:
                self.usage_seen.clear()
            if lines:
                with (self.store.root / f"usage-{now().strftime('%Y-%m')}.jsonl").open('a', encoding='utf-8') as f:
                    f.write(''.join(lines))
        return len(lines)

    def usage(self, days=14):
        """Usage events and journal rows (without task Markdown) from the last `days` days, for a usage review."""
        cutoff = now() - dt.timedelta(days=days)

        def rows(prefix):
            for path in sorted(self.store.root.glob(f'{prefix}-*.jsonl')):
                if path.stem.removeprefix(prefix + '-') < cutoff.strftime('%Y-%m'):
                    continue
                for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
                    try:
                        row = json.loads(line)
                        if dt.datetime.fromisoformat(row.get('got') or row['time']) >= cutoff:
                            yield row
                    except (ValueError, KeyError, TypeError, AttributeError):
                        continue

        journal = []
        for row in rows('journal'):
            op = row.get('op') or {}
            slim = {'time': row.get('time'), 'kind': row.get('kind'), 'type': op.get('type') or row.get('type'), 'op': op.get('id'),
                    'task': row.get('task') or (op.get('task') or {}).get('id'), 'status': row.get('status'),
                    'device': row.get('device'), 'who': row.get('who'), 'agent': row.get('agent'), 'error': row.get('error'),
                    'added': row.get('added'), 'removed': row.get('removed'), 'changed': row.get('changed')}
            journal.append({k: v for k, v in slim.items() if v is not None})
        return {'since': iso(cutoff), 'events': list(rows('usage')), 'journal': journal}


def body_json(handler, limit=2 * 1024 * 1024):
    if handler.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
        raise ValueError('json only')
    size = int(handler.headers.get('Content-Length') or 0)
    if not 0 < size <= limit or handler.headers.get('Transfer-Encoding'):
        raise ValueError('invalid body size')
    handler.connection.settimeout(15)
    raw = handler.rfile.read(size)
    if len(raw) != size:
        raise ValueError('incomplete request body')
    body = json.loads(raw)
    if not isinstance(body, dict):
        raise ValueError('expected an object')
    return body


def route(handler, todo, method, path, query):
    """Return True if handled."""
    agent_route = path.startswith('/todo/api/agent/')
    if agent_route:
        agent = handler.headers.get('X-Todo-Agent', '')
        # Browsers cannot send this header cross-origin without a preflight this server never answers.
        if not AGENT_RE.fullmatch(agent) or handler.headers.get('Origin') or \
                handler.headers.get('Sec-Fetch-Site') not in (None, 'none'):
            handler.deny(403, 'agent routes need X-Todo-Agent and no browser origin')
            return True
        try:
            return agent_api(handler, todo, method, path, query, agent)
        except Conflict as error:
            handler.json({'error': str(error), 'conflict': True}, 409)
        except ReadOnly as error:
            handler.json({'error': str(error)}, 503)
        except (ValueError, TypeError, KeyError) as error:
            handler.deny(400, str(error))
        return True
    if method == 'POST' and not handler.same_origin():
        handler.deny(403, 'cross-origin')
        return True
    store = todo.store
    try:
        if method == 'GET' and path == '/todo/api/state':
            data = store.state()
            stable = {k: v for k, v in data.items() if k != 'now'}
            tag = '"' + hashlib.sha256(json.dumps(stable, sort_keys=True, default=str).encode()).hexdigest()[:24] + '"'
            if handler.headers.get('If-None-Match') == tag:
                handler.send(304, headers={'ETag': tag, 'Cache-Control': 'no-store'})
            else:
                handler.json(data, headers={'ETag': tag})
            return True
        if method == 'GET' and path == '/todo/api/wait':
            # Long poll: answers as soon as the file or the journal changes (or after 25 s), so open apps
            # show an edit as soon as Dropbox delivers it.
            seen = query.get('v', [''])[0]
            end = time.time() + 25
            while True:
                store.refresh()
                version = f'{store.rev}:{store.seq}'
                if version != seen or time.time() >= end:
                    break
                time.sleep(0.5)
            handler.json({'v': version})
            return True
        if method == 'GET' and path == '/todo/api/history':
            tid = query.get('task', [''])[0]
            handler.json({'history': store.task_history(tid)})
            return True
        if method == 'GET' and path == '/todo/api/search':
            # The browser filters and ranks these before it shows 200, so it needs every match.
            handler.json({'items': store.search_archive(query.get('q', [''])[0], limit=5000)})
            return True
        if method == 'GET' and path == '/todo/api/push/key':
            handler.json({'key': todo.vapid()['public']})
            return True
        if method == 'POST' and path == '/todo/api/ops':
            body = body_json(handler)
            ops = body.get('ops')
            if not isinstance(ops, list) or len(ops) > 50:
                return handler.deny(400, 'expected up to 50 ops') or True
            device = handler.sync_device()
            name = device.get('device_name') or body.get('device_name') or ''
            results = store.apply(ops, device=name or device.get('browser_device_id', ''), who='browser')
            handler.json({'results': results, 'rev': store.rev})
            return True
        if method == 'POST' and path == '/todo/api/push/subscribe':
            body = body_json(handler, 16384)
            sub = body.get('subscription') or {}
            if not isinstance(sub, dict) or not str(sub.get('endpoint', '')).startswith('https://') or \
                    not isinstance(sub.get('keys'), dict):
                return handler.deny(400, 'invalid subscription') or True
            subs = todo.subscriptions()
            key = hashlib.sha256(sub['endpoint'].encode()).hexdigest()[:16]
            name = handler.sync_device().get('device_name') or str(body.get('name', ''))[:40]
            subs[key] = {'endpoint': sub['endpoint'], 'keys': {k: str(v) for k, v in sub['keys'].items()},
                         'name': name, 'added': iso()}
            todo.save_subscriptions(subs)
            handler.json({'ok': True, 'devices': len(subs)})
            return True
        if method == 'POST' and path == '/todo/api/push/unsubscribe':
            body = body_json(handler, 4096)
            subs = todo.subscriptions()
            key = hashlib.sha256(str(body.get('endpoint', '')).encode()).hexdigest()[:16]
            removed = subs.pop(key, None) is not None
            if removed:
                todo.save_subscriptions(subs)
            handler.json({'ok': removed, 'devices': len(subs)})
            return True
        if method == 'POST' and path == '/todo/api/usage':
            body = body_json(handler, 512 * 1024)
            device = handler.sync_device()
            handler.json({'ok': todo.record_usage(body.get('events'), device.get('device_name') or device.get('browser_device_id', ''))})
            return True
        if method == 'POST' and path == '/todo/api/push/test':
            body_json(handler, 4096)
            row = store.notify(f'test:{new_id()}', 'TODO test', 'Notifications work on this device.', '#/today', 'test')
            handler.json({'ok': bool(row), 'devices': len(todo.subscriptions())})
            return True
    except (ValueError, TypeError) as error:
        handler.deny(400, str(error))
        return True
    except OSError as error:
        handler.deny(503, f'TODO storage unavailable: {error}')
        return True
    return False


def agent_api(handler, todo, method, path, query, agent):
    store = todo.store
    sub = path.removeprefix('/todo/api/agent/')
    if method == 'GET':
        if sub == 'ready':
            handler.json({'tasks': store.ready(query.get('agent', [None])[0]), 'rev': store.rev})
        elif sub == 'state':
            data = store.state()
            handler.json({k: data[k] for k in ('rev', 'items', 'conflicts', 'today', 'runs', 'writes')})
        elif sub == 'stats':
            handler.json(store.stats())
        elif sub == 'usage':
            handler.json(todo.usage(min(max(int(query.get('days', ['14'])[0]), 1), 92)))
        elif sub == 'history':
            handler.json({'history': store.task_history(query.get('task', [''])[0])})
        elif sub == 'search':
            q = query.get('q', [''])[0].lower().split()
            data = store.state()
            items = [i for i in data['items'] if all(w in (i['text'] + ' ' + i['body'] + ' ' + i.get('parent_text', '')).lower() for w in q)]
            handler.json({'items': items + store.search_archive(' '.join(q))})
        else:
            handler.deny(404, 'not found')
        return True
    body = body_json(handler)
    if sub == 'claim':
        handler.json(store.claim(body.get('task') or {}, body.get('agent') or agent))
    elif sub == 'report':
        data = dict(body)
        if data.get('result'):
            data['url'] = todo.save_result(body['run'], str(data['result'])[:400000])
        res = store.report(body.get('run', ''), body.get('status', ''), data)
        run = store.runs.get(body.get('run'))
        if res['status'] in ('done', 'partial', 'review', 'blocked', 'failed', 'handoff') and run:
            kind = 'blocked' if res['status'] in ('blocked', 'failed') else 'agent'
            title = {'done': 'Done', 'partial': 'Progress', 'review': 'Ready for review', 'handoff': 'Handoff ready',
                     'blocked': 'Blocked', 'failed': 'Failed'}[res['status']] + f" · @{run['agent']}"
            store.notify(f"run:{body['run']}:{res['status']}", title, (body.get('summary') or '')[:200],
                         f"#/t/{run['task']}", kind, run['task'])
        handler.json(res)
    elif sub == 'suggest':
        handler.json(store.suggest(body, who=agent))
    elif sub == 'ops':
        ops = body.get('ops') or []
        for op in ops:
            if isinstance(op, dict) and op.get('type') == 'delete':
                if not store.agent_may_delete((op.get('task') or {}).get('id'), agent):
                    raise ValueError('agents may delete only tasks they added and nobody has changed since')
                continue
            if not isinstance(op, dict) or op.get('type') not in AGENT_OPS:
                raise ValueError(f'agents may use only {sorted(AGENT_OPS)} (delete: only their own untouched additions)')
            if op['type'] == 'state' and op.get('to') == 'x':
                raise ValueError('agents complete tasks only through a verified run report')
            if op['type'] == 'add':
                new = op.setdefault('new', {})
                if new.get('parent'):
                    with store.lock:
                        store.refresh()
                        p = store.locate(store.doc, new['parent'])
                    if p.section not in ('suggested', 'inbox'):
                        raise ValueError('agents add subtasks to Suggested or Inbox; the user accepts into Queue')
                    new['section'] = p.section
                elif new.get('section', 'suggested') not in ('suggested', 'inbox'):
                    raise ValueError('agents add to Suggested or Inbox; the user accepts into Queue')
                else:
                    new['section'] = new.get('section', 'suggested')
        handler.json({'results': store.apply(ops, device=agent, who='agent'), 'rev': store.rev})
    elif sub == 'card':
        handler.json(todo.card(body, agent))
    elif sub == 'handoff':
        # Manual handoff for environments the dispatcher cannot run (e.g. ChatGPT): a prompt the user can paste.
        claim = store.claim(body.get('task') or {}, body.get('agent') or agent)
        url = todo.save_result(claim['run'], body.get('prompt', ''))
        res = store.report(claim['run'], 'handoff', {'summary': body.get('summary') or 'Prompt ready to paste',
                                                     'url': url})
        store.notify(f"run:{claim['run']}:handoff", f"Handoff ready · @{claim['task'].get('agents', ['?'])[0]}",
                     claim['task']['text'][:200], f"#/t/{claim['task']['id']}", 'agent', claim['task']['id'])
        handler.json(res)
    else:
        handler.deny(404, 'not found')
    return True
