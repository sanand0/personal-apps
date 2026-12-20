"""TODO: operations on @todo.md, an append-only journal, retained snapshots, reconciliation and agent claims.

Markdown stays authoritative for task content. Plutonium is the only application writer, but VS Code and Dropbox on
other devices write the same file independently, so every operation re-reads the latest file, finds its task by ID,
fingerprint or revision alignment, changes only that task's lines and writes atomically only if the file is
unchanged since it was read. Every acknowledged operation records what it expects the file to show afterwards; a later
external save that undoes it becomes a visible conflict, never a silent loss. See todo/AGENTS.md.
"""
import datetime as dt
import difflib
import gzip
import hashlib
import json
import os
import re
import secrets
import threading
import time
from functools import lru_cache
from pathlib import Path

import todo_md as md

SETTLE_SECONDS = 6            # an external save must stay unchanged this long before checks run or the app writes
REVERT_SECONDS = 5 * 60      # uncheck + recheck inside this window restores the original date and position
WATCH_SECONDS = 72 * 3600    # how long acknowledged operations are checked against later external saves
LEASE_SECONDS = 45 * 60      # agent claim lease
OP_TYPES = {'due', 'priority', 'mention', 'add', 'state', 'skip', 'unskip', 'edit', 'move', 'schedule', 'deadline', 'delegate', 'delete', 'undo',
            'keep', 'accept', 'reject', 'resolve', 'habit', 'check', 'reset', 'prefs'}
TOKEN = re.compile(r'[A-Za-z0-9_.:-]{1,80}')
ID = re.compile(r'[a-z0-9]{4,16}')
TASK_LINK = re.compile(r'https?://[^\s<>\[\]()"\x27]+')
EXTERNAL = re.compile(r'\b(send|email|e-mail|message|reply|whatsapp|post|publish|deploy|merge|pay|transfer|delete|'
                      r'invite|tell|share|submit|grade|marks?|announce|order|book|buy|sign)\b', re.I)


class Conflict(Exception):
    """An operation could not be applied safely. The reason is shown to the user."""


class ReadOnly(Exception):
    """The file needs attention before the app may write to it again."""


def now():
    return dt.datetime.now().astimezone()


def iso(t=None):
    return (t or now()).isoformat(timespec='seconds')


def digest(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode('utf-8')).hexdigest()[:16]


def new_id():
    alphabet = 'abcdefghijkmnpqrstuvwxyz23456789'
    return ''.join(secrets.choice(alphabet) for _ in range(6))


key_of = md.key_of


def norm_md(text):
    """Item Markdown compared without its ID comment or trailing blanks."""
    return md.strip_id(text).rstrip()


class TodoStore:
    def __init__(self, cfg):
        t = cfg.get('todo') or {}
        home = Path.home()
        self.path = Path(t.get('file', home / 'Dropbox/notes/@todo.md')).expanduser()
        # Plutonium's server is the only writer, so its journal, snapshots and results stay on its own disk, out of
        # Dropbox (deploy/move_todo_data.py moved them). Dev servers and tests keep theirs private.
        shared = cfg.get('host') == 'plutonium' and not cfg.get('dev')
        default_data = home / '.local/share/ai-chat-viewer/todo' if shared else Path(cfg.get('cache', home / '.cache/ai-chat-viewer')) / 'todo-data'
        self.root = Path(t.get('data', default_data)).expanduser()
        self.private = Path(t.get('private', Path(cfg.get('cache', home / '.cache/ai-chat-viewer')) / 'todo')).expanduser()
        self.archive = Path(t.get('archive', self.path.parent / 'archive/todo-archive.md')).expanduser()
        self.lists_path = Path(t.get('lists', self.path.parent / 'todo-checklists.md')).expanduser()
        self.habits_path = Path(t.get('habits', self.path.parent / 'habits.md')).expanduser()
        self.extra_lists = {name: Path(p).expanduser() for name, p in t.get('extra_lists', {
            'Weekly tasks': str(self.path.parent / 'weekly-tasks.md'),
            'Agent queue': str(self.path.parent / 'agent-queue.md')}).items()}
        self.writes = bool(t.get('writes', False))
        self.agents = t.get('agents', list(md.AGENTS))
        self.lock = threading.RLock()
        self.raw = None
        self.doc = None
        self.rev = ''
        self.stat = None
        self.readonly = ''
        self.seq = 0
        self.ops = {}            # op id -> journal row
        self.history = {}        # task id -> [journal rows]
        self.conflicts = {}      # conflict id -> row (open ones)
        self.resolved = set()    # conflict ids already decided: never raised again
        self.noticed_ops = set()
        self.observed = {}       # revision -> external saves that produced it, in journal order
        self.id_fp = {}          # task id -> fingerprint it last had, to find it again if its ID comment is lost
        self.changed_at = 0.0    # when an external save was last seen
        self.pending_check = None  # the document before a burst of external saves, checked once they settle
        self.claims = {}         # task id -> claim row
        self.runs = {}           # run id -> latest row
        self.notified = {}       # dedup key -> row
        self.notifications = []  # recent notify rows
        self.habits = {}         # (habit, date) -> row
        self.suggestions = {}    # suggestion task id -> row
        self.cards = {}          # swipe card id -> row
        self.prefs = {'discreet': False, 'reminders': True, 'deadlines': True, 'agents': True, 'remind_at': '08:00'}
        self.watch = []          # acknowledged effects still being checked
        self.autos = []          # changes an external save undid that the server resolved on its own
        self.listeners = []
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / 'snapshots').mkdir(exist_ok=True)
        self.load_journal()
        self.refresh()

    # ------------------------------------------------------------ journal

    def journal_files(self):
        return sorted(self.root.glob('journal-*.jsonl'))

    def load_journal(self):
        for path in self.journal_files():
            raw = path.read_bytes()
            if raw and not raw.endswith(b'\n'):
                end = raw.rfind(b'\n') + 1
                (path.with_suffix(f'.{digest(raw[end:])}.partial')).write_bytes(raw[end:])
                with path.open('r+b') as f:
                    f.truncate(end)
                raw = raw[:end]
            for line in raw.splitlines():
                try:
                    self.index(json.loads(line))
                except ValueError:
                    raise ReadOnly(f'Invalid TODO journal line in {path.name}')

    def index(self, row):
        self.seq = max(self.seq, row.get('seq', 0))
        kind = row.get('kind')
        if kind == 'op':
            self.ops[row['op']['id']] = row
            for effect in row.get('effects', []):
                if effect.get('task'):
                    self.history.setdefault(effect['task'], []).append(row)
                    if fp := fp_of_markdown((effect.get('after') or {}).get('markdown')):
                        self.id_fp[effect['task']] = fp
                    t = dt.datetime.fromisoformat(row['time']).timestamp()
                    if effect.get('expect') and now().timestamp() - t < WATCH_SECONDS:
                        self.watch.append({'op': row['op']['id'], 'time': row['time'], **effect})
            if row['op'].get('type') == 'prefs':
                self.prefs.update(row['op'].get('prefs', {}))
            if row['op'].get('type') == 'habit':
                op = row['op']
                self.habits[(op['habit'], op['date'])] = row
        elif kind == 'conflict':
            self.conflicts[row['conflict']] = row
            if row.get('type') == 'overwritten':
                self.noticed_ops.update(row.get('ops', []))
        elif kind == 'resolve':
            c = self.conflicts.get(row['conflict'])
            if c and row.get('original') in c.get('ops', []):
                remaining = [oid for oid in c['ops'] if oid != row['original']]
                if remaining:
                    self.conflicts[row['conflict']] = {**c, 'ops': remaining}
                    return
            self.conflicts.pop(row['conflict'], None)
            self.resolved.add(row['conflict'])
        elif kind == 'observe' and row.get('from'):
            self.observed.setdefault(row['rev'], []).append(row)
        elif kind == 'claim':
            self.claims[row['task']] = row
            if row.get('fp'):
                self.id_fp[row['task']] = row['fp']
        elif kind == 'release':
            if self.claims.get(row['task'], {}).get('run') == row.get('run'):
                self.claims.pop(row['task'], None)
        elif kind == 'run':
            self.runs[row['run']] = {**self.runs.get(row['run'], {}), **row}
            if row.get('status') in ('done', 'partial', 'blocked', 'failed', 'review', 'handoff') and \
                    self.claims.get(row.get('task'), {}).get('run') == row['run']:
                self.claims.pop(row['task'], None)
            if row.get('task'):
                self.history.setdefault(row['task'], []).append(row)
        elif kind == 'auto':
            self.autos.append(row)
            self.noticed_ops.add(row['op'])
            self.autos = self.autos[-100:]
            if row.get('task'):
                self.history.setdefault(row['task'], []).append(row)
        elif kind == 'notify':
            self.notified[row['key']] = row
            self.notifications.append(row)
            self.notifications = self.notifications[-300:]
        elif kind == 'suggest':
            self.suggestions[row['task']] = row
        elif kind == 'card':
            self.cards[row['card']] = {**self.cards.get(row['card'], {}), **row}
        elif kind in ('observe', 'write') and row.get('task'):
            self.history.setdefault(row['task'], []).append(row)

    def append(self, rows):
        """Flush before acknowledging. Plutonium is the only journal writer."""
        if not rows:
            return
        month = now().strftime('%Y-%m')
        path = self.root / f'journal-{month}.jsonl'
        data = b''
        for row in rows:
            self.seq += 1
            row['seq'] = self.seq
            row.setdefault('time', iso())
            data += json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
        with path.open('ab') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        for row in rows:
            self.index(row)
        for listener in self.listeners:
            try:
                listener(rows)
            except Exception:
                pass

    # ------------------------------------------------------------ file

    def snapshot(self, raw):
        rev = digest(raw)
        path = self.root / 'snapshots' / f'{rev}.md.gz'
        if not path.exists():
            temp = path.with_name(f'~{rev}.tmp')
            temp.write_bytes(gzip.compress(raw, 6))
            os.replace(temp, path)
        return rev

    def load_snapshot(self, rev):
        path = self.root / 'snapshots' / f'{rev}.md.gz'
        try:
            return gzip.decompress(path.read_bytes()).decode('utf-8')
        except OSError:
            return None

    def dropbox_copies(self):
        stem = self.path.stem
        return sorted(p for p in self.path.parent.glob(f'{stem}*conflicted copy*{self.path.suffix}'))

    def read_file(self):
        for attempt in range(5):
            st = self.path.stat()
            raw = self.path.read_bytes()
            st2 = self.path.stat()
            if (st.st_mtime_ns, st.st_size) == (st2.st_mtime_ns, st2.st_size) and len(raw) == st2.st_size:
                return raw, st2
            time.sleep(0.1)
        raise ReadOnly('@todo.md keeps changing while being read')

    def refresh(self):
        """Re-read the file if it changed. External saves show at once; checks wait until the file settles."""
        with self.lock:
            try:
                st = self.path.stat()
            except OSError:
                self.readonly = '@todo.md is missing'
                return False
            if self.stat and (st.st_mtime_ns, st.st_size) == (self.stat.st_mtime_ns, self.stat.st_size):
                self.settle()
                return False
            raw, st = self.read_file()
            try:
                text = raw.decode('utf-8')
            except UnicodeDecodeError:
                self.readonly = '@todo.md is not valid UTF-8; the app will not write until it is repaired'
                self.stat = st
                self.changed_at = time.time()
                return True
            if self.readonly.startswith('@todo.md is not valid UTF-8') or self.readonly == '@todo.md is missing':
                self.readonly = ''
            doc = md.parse(text)
            previous = self.doc
            if previous is None:
                self.guard_shrink(None, doc, raw)
            rev = self.snapshot(raw)
            changed = raw != self.raw
            old_rev = self.rev
            self.raw, self.doc, self.rev, self.stat = raw, doc, rev, st
            if changed and previous is not None:
                summary = summarize(previous, doc)
                self.append([{'kind': 'observe', 'from': old_rev, 'rev': rev, **summary}])
                # Half-saved states (a stray bracket, a date being typed, a broken ID) are normal while editing:
                # compare the document from before the burst with the one after it settles.
                if self.pending_check is None:
                    self.pending_check = (previous, old_rev)
                self.changed_at = time.time()
            self.settle()
            return changed

    def settled(self):
        return time.time() - self.changed_at >= SETTLE_SECONDS

    def settle(self):
        if not self.settled():
            return
        if self.pending_check is not None:
            (previous, previous_rev), self.pending_check = self.pending_check, None
            self.guard_shrink(previous, self.doc, self.raw, previous_rev)
            self.check_watch()
        self.check_copies()
        self.retry_results()

    def wait_settled(self, limit=15):
        """Writers wait for a quiet file, so the app never writes into the middle of someone's editing."""
        end = time.time() + limit
        while True:
            with self.lock:
                self.refresh()
                left = SETTLE_SECONDS - (time.time() - self.changed_at)
                if left <= 0 or time.time() >= end:
                    return
            time.sleep(min(left, 1.0))

    def guard_shrink(self, previous, doc, raw, previous_rev=None):
        """A truncated or emptied file (a Dropbox hiccup, a stale editor buffer) must not become the new truth."""
        tasks = len(doc.tasks())
        if not raw.strip() or (previous is not None and len(previous.tasks()) > 40 and tasks < 0.7 * len(previous.tasks())):
            cid = 'shrink-' + digest(raw)
            if cid not in self.conflicts:
                self.append([{'kind': 'conflict', 'conflict': cid, 'type': 'shrunk', 'rev': digest(raw),
                              'message': f'@todo.md shrank from {len(previous.tasks()) if previous else 0} to {tasks} '
                                         'tasks. Writes are paused until you confirm or restore it.',
                              'restore': previous_rev or self.rev}])
        self.readonly = ''
        if any(c.get('type') == 'shrunk' for c in self.conflicts.values()):
            self.readonly = 'Writes are paused: @todo.md shrank unexpectedly. Restore or confirm it in the app.'

    def check_copies(self):
        for path in self.dropbox_copies():
            cid = 'copy-' + digest(path.name)
            if cid in self.resolved:
                continue
            try:
                other_raw = path.read_bytes()
            except OSError:
                continue
            if (self.root / 'snapshots' / f'{digest(other_raw)}.md.gz').exists() and self.auto_reapply():
                # The copy is a version the app itself wrote or saw: everything in it is already in the journal,
                # and the app's changes the other side missed were just reapplied.
                dest = self.root / 'conflicts' / f"{now():%Y%m%d-%H%M%S}-{path.name}"
                dest.parent.mkdir(exist_ok=True)
                os.replace(path, dest)
                self.append([{'kind': 'resolve', 'conflict': cid, 'choice': 'auto-merged', 'archived': str(dest)}])
                self.notify(f'merged:{cid}', 'Merged a Dropbox conflicted copy',
                            'Your edits were kept and the app\'s changes reapplied. The copy is archived.', '#/today', 'system')
                continue
            if cid not in self.conflicts:
                other = other_raw.decode('utf-8', 'replace')
                diff = list(difflib.unified_diff(self.raw.decode('utf-8', 'replace').splitlines(),
                                                 other.splitlines(), '@todo.md', path.name, n=1, lineterm=''))
                self.append([{'kind': 'conflict', 'conflict': cid, 'type': 'dropbox-copy', 'path': str(path),
                              'message': f'Dropbox made a conflicted copy: {path.name}. Merge what you need, then '
                                         'archive the copy.', 'diff': '\n'.join(diff[:400])}])

    def auto_reapply(self):
        """Reapply every change an external save undid. True if nothing is left to decide."""
        for conflict in [c for c in self.conflicts.values() if c.get('type') == 'overwritten']:
            try:
                self.resolve(conflict, 'reapply', {})
            except (Conflict, ReadOnly, ValueError):
                return False
            self.append([{'kind': 'resolve', 'conflict': conflict['conflict'], 'choice': 'reapply-auto'}])
        return True

    def retry_results(self):
        """Agent results that could not be attached (the task was mid-edit or lost its ID) are retried, never dropped."""
        for conflict in [c for c in self.conflicts.values() if c.get('type') == 'result']:
            run = self.runs.get(conflict['run'])
            try:
                item = self.locate(self.doc, {'id': conflict['task'], 'fp': conflict.get('fp')}, required=False)
            except Conflict:
                item = None
            if run and item:
                self.deliver_result(conflict['run'], run, item, conflict['status'], conflict['note'])
                self.append([{'kind': 'resolve', 'conflict': conflict['conflict'], 'choice': 'delivered'}])

    def write(self, new_text, expect_raw):
        """Atomic replace from a temporary sibling that Dropbox ignores, only if the file still matches what we read.
        A writer that saves between our final check and the rename can still be overwritten; the next refresh then
        sees our version, and the retained snapshot of theirs is not available because we never read it. That window
        is milliseconds; see AGENTS.md."""
        if not self.writes:
            raise ReadOnly('Writes are disabled in this configuration')
        if self.readonly:
            raise ReadOnly(self.readonly)
        data = new_text.encode('utf-8')
        temp = self.path.with_name('~todo-write.tmp')
        with temp.open('wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(20):
            current, st = self.read_file()
            if current != expect_raw:
                temp.unlink(missing_ok=True)
                return False
            try:
                os.replace(temp, self.path)
                break
            except PermissionError:
                time.sleep(0.15)
        else:
            temp.unlink(missing_ok=True)
            raise ReadOnly('@todo.md is locked by another program')
        self.raw = data
        self.doc = md.parse(new_text)
        self.rev = self.snapshot(data)
        self.stat = self.path.stat()
        return True

    # ------------------------------------------------------------ locating tasks

    def locate(self, doc, ref, required=True):
        """Find one item from {id, fp, text, base}. Ambiguity is a conflict, never a guess."""
        if not isinstance(ref, dict):
            raise ValueError('task reference required')
        rid, fp = ref.get('id'), ref.get('fp')
        if rid:
            if not ID.fullmatch(rid):
                raise ValueError('invalid task id')
            found = doc.by_id(rid)
            if len(found) == 1:
                return found[0]
            if len(found) > 1:
                raise Conflict(f'Two tasks share the ID {rid}. Remove one ID comment in @todo.md.')
            # The ID comment was lost (an older copy saved over it): find the task by the text it last had.
            known = self.id_fp.get(rid)
            if known:
                same = [i for i in doc.items if i.fp == known and i.id is None]
                if len(same) == 1:
                    return same[0]
        if fp:
            found = [i for i in doc.items if i.fp == fp]
            if len(found) > 1 and ref.get('parent'):
                p_ref = ref['parent']
                pkey = p_ref.get('id') or ('fp:' + p_ref['fp']) if isinstance(p_ref, dict) else p_ref
                scoped = [i for i in found if i.parent is not None and
                          (i.parent.id == pkey or key_of(i.parent) == pkey or ('fp:' + i.parent.fp) == pkey)]
                if scoped:
                    found = scoped
            if rid and len(found) > 1:
                found = [i for i in found if i.id in (None, rid)] or found
            if len(found) == 1:
                return found[0]
            if len(found) > 1:
                pick = self.by_base_order(doc, ref, found)
                if pick:
                    return pick
                raise Conflict('Several identical tasks match; edit one in VS Code or pick it again.')
        pick = self.by_alignment(doc, ref)
        if pick:
            return pick
        if required:
            raise Conflict('This task changed or moved elsewhere, and no single task clearly matches it now.')
        return None

    def by_base_order(self, doc, ref, found):
        base_text = self.load_snapshot(ref.get('base', '')) if ref.get('base') else None
        if not base_text:
            return None
        base = md.parse(base_text)
        same = [i for i in base.items if i.fp == ref['fp']]
        line = ref.get('line')
        if len(same) == len(found) and line:
            for index, item in enumerate(same):
                if item.start + 1 == line:
                    return found[index]
        return None

    def by_alignment(self, doc, ref):
        """The task's text changed since the client saw it. Align the client's base revision with the current file and
        accept the item at the mapped line if its text is still similar, and no other item is similar too."""
        text = ref.get('text')
        if not text:
            return None
        plain = md.strip_id(text)
        scored = []
        for item in doc.items:
            ratio = difflib.SequenceMatcher(None, plain, md.strip_id(item.text), autojunk=False).ratio()
            if ratio >= 0.6:
                scored.append((ratio, item))
        if not scored:
            return None
        scored.sort(key=lambda pair: -pair[0])
        base_text = self.load_snapshot(ref.get('base', '')) if ref.get('base') else None
        if base_text and ref.get('line'):
            # The task's base line sits in a changed region: accept the one similar item inside that region.
            base_lines = md.split_lines(base_text)
            matcher = difflib.SequenceMatcher(None, base_lines, doc.lines, autojunk=False)
            target = ref['line'] - 1
            for tag, i1, i2, j1, j2 in matcher.get_opcodes():
                if i1 <= target < i2 and tag == 'replace':
                    inside = [item for ratio, item in scored if j1 <= item.start < j2]
                    if len(inside) == 1:
                        return inside[0]
                    return None
                if i1 <= target < i2:
                    break
        # Without alignment, accept only a clear winner.
        if scored[0][0] >= 0.9 and (len(scored) == 1 or scored[1][0] < scored[0][0] - 0.15):
            return scored[0][1]
        return None

    # ------------------------------------------------------------ operations

    def apply(self, ops, device='', who='browser'):
        """Apply a batch in order. Returns one result per op. Idempotent by op id."""
        results = []
        self.wait_settled()
        with self.lock:
            self.refresh()
            for op in ops:
                results.append(self.apply_one(op, device, who))
        return results

    def apply_one(self, op, device, who):
        if not isinstance(op, dict) or not TOKEN.fullmatch(str(op.get('id', ''))) or op.get('type') not in OP_TYPES:
            return {'id': op.get('id') if isinstance(op, dict) else None, 'status': 'invalid', 'error': 'invalid op'}
        if op['id'] in self.ops:
            row = self.ops[op['id']]
            return {'id': op['id'], 'status': row.get('status', 'applied'), 'error': row.get('error'),
                    'task': row.get('task'), 'rev': row.get('rev'), 'duplicate': True}
        if op['type'] in ('habit', 'prefs', 'resolve', 'check', 'reset'):
            return self.apply_meta(op, device, who)
        for attempt in range(6):
            raw, doc = self.raw, self.doc
            try:
                lines, effects, task_id = self.compute(doc, op)
            except Conflict as error:
                row = {'kind': 'op', 'op': op, 'device': device, 'who': who, 'status': 'conflict', 'error': str(error),
                       'rev': self.rev}
                if op.get('task', {}).get('id'):
                    row['effects'] = [{'task': op['task']['id']}]
                self.append([row])
                return {'id': op['id'], 'status': 'conflict', 'error': str(error), 'rev': self.rev}
            except (ValueError, TypeError, KeyError) as error:
                return {'id': op['id'], 'status': 'invalid', 'error': str(error)}
            text = ''.join(lines)
            if text != raw.decode('utf-8'):
                try:
                    written = self.write(text, raw)
                except ReadOnly as error:
                    return {'id': op['id'], 'status': 'readonly', 'error': str(error), 'rev': self.rev}
                if not written:
                    self.stat = None
                    self.refresh()
                    continue
            status = 'applied' if effects else 'noop'
            self.append([{'kind': 'op', 'op': op, 'device': device, 'who': who, 'status': status, 'rev': self.rev,
                          'task': task_id, 'effects': effects}])
            return {'id': op['id'], 'status': status, 'task': task_id, 'rev': self.rev}
        return {'id': op['id'], 'status': 'retry', 'error': '@todo.md kept changing; will retry'}

    def place(self, doc, item):
        """Where an item sits: enough to put it back later."""
        if item.parent is not None:
            siblings = list(item.parent.children)
            index = siblings.index(item) if item in siblings else -1
            prev = key_of(siblings[index - 1]) if index > 0 else None
            nxt = key_of(siblings[index + 1]) if 0 <= index < len(siblings) - 1 else None
            return {'section': item.section, 'group': item.group, 'month': item.month,
                    'parent': key_of(item.parent), 'prev': prev, 'next': nxt,
                    'offset': item.start - item.parent.start,
                    'state': item.state, 'indent': item.indent, 'markdown': item.markdown(doc.lines)}
        group = [i for i in doc.items if i.parent is None and i.section == item.section
                 and i.group == item.group and i.month == item.month]
        index = group.index(item) if item in group else -1
        prev = key_of(group[index - 1]) if index > 0 else None
        nxt = key_of(group[index + 1]) if 0 <= index < len(group) - 1 else None
        return {'section': item.section, 'group': item.group, 'month': item.month, 'prev': prev, 'next': nxt,
                'state': item.state, 'indent': item.indent, 'markdown': item.markdown(doc.lines)}

    def ensure_id(self, lines, item, rid):
        if item.id:
            return lines, item.id
        if '<!-- id:' in item.text or 'id:' in item.text and '<!--' in item.text:
            raise Conflict('This task\'s ID comment looks broken. Fix it in @todo.md, then try again.')
        tid = rid if rid and ID.fullmatch(rid) and not md.parse(''.join(lines)).by_id(rid) else new_id()
        return md.replace_first_line(lines, item, md.with_id(item.text, tid)), tid

    def reparse_find(self, lines, tid):
        doc = md.parse(''.join(lines))
        found = doc.by_id(tid)
        return doc, found[0] if found else None

    def insert_at(self, doc, block_md, place_or_kind, today):
        """Insert an item's Markdown at a remembered place, or at the top of the current group of a kind."""
        lines = list(doc.lines)
        nl = doc.newline
        block = md.split_lines(block_md)
        old_indent = md.indent_of(block[0]) if block else 2
        if isinstance(place_or_kind, dict):
            p = place_or_kind
            if p.get('parent'):
                pkey = p['parent']
                parent = next((i for i in doc.items if i.parent is None and
                               (i.id == pkey or key_of(i) == pkey or ('fp:' + i.fp) == pkey)), None)
                if parent is not None:
                    sub_indent = parent.indent + 2
                    keyed = {}
                    for c in parent.children:
                        keyed[key_of(c)] = keyed[f'fp:{pkey}:{c.fp}'] = keyed['fp:' + c.fp] = c
                    if p.get('prev') in keyed:
                        return md.insert(lines, keyed[p['prev']].end, md.reindent(block, old_indent, sub_indent, nl), nl)
                    if p.get('next') in keyed:
                        return md.insert(lines, keyed[p['next']].start, md.reindent(block, old_indent, sub_indent, nl), nl)
                    off = p.get('offset')
                    if isinstance(off, int) and 0 < off <= parent.end - parent.start and not parent.children:
                        at = parent.start + off
                    else:
                        at = parent.children[0].start if parent.children and p.get('prev') is None else parent.end
                    return md.insert(lines, at, md.reindent(block, old_indent, sub_indent, nl), nl)
            group = [i for i in doc.items if i.parent is None and i.section == p['section']
                     and i.group == p['group'] and i.month == p['month']]
            keyed = {}
            for i in group:
                keyed[key_of(i)] = keyed['fp:' + i.fp] = i
            if p.get('prev') in keyed:
                anchor = keyed[p['prev']]
                return md.insert(lines, anchor.end, md.reindent(block, old_indent, anchor.indent, nl), nl)
            if p.get('next') in keyed:
                anchor = keyed[p['next']]
                return md.insert(lines, anchor.start, md.reindent(block, old_indent, anchor.indent, nl), nl)
            for g in doc.groups:
                if g.label == p['group'] and g.month == p['month'] and g.kind == p['section']:
                    return md.insert(lines, g.line + 1, md.reindent(block, old_indent, g.child_indent, nl), nl)
            kind = p['section'] if p['section'] in ('queue', 'inbox', 'suggested', 'done') else 'queue'
        else:
            kind = place_or_kind
        lines, at, child = md.ensure_group(doc, kind, today)
        return md.insert(lines, at, md.reindent(block, old_indent, child, nl), nl)

    def agent_may_delete(self, tid, agent):
        """An agent may take back only what it added, while nobody has touched it since (in the app or the file)."""
        applied = [r for r in self.history.get(tid, []) if r.get('kind') == 'op' and r.get('status') == 'applied']
        if len(applied) != 1 or applied[0]['op']['type'] != 'add' or applied[0].get('who') != 'agent' \
                or applied[0].get('device') != agent:
            return False
        added = next((e.get('after') or {} for e in applied[0].get('effects', []) if e.get('task') == tid), {})
        return self.item_markdown(tid) == added.get('markdown')

    def item_markdown(self, tid):
        """The task's current lines, or None if it is not in the file."""
        doc = md.parse(self.read_file()[0].decode('utf-8'))
        item = next((i for i in doc.items if i.id == tid), None)
        return item.markdown(doc.lines) if item else None

    def last_effect(self, tid):
        rows = [r for r in self.history.get(tid, []) if r.get('kind') == 'op' and r.get('status') == 'applied']
        for row in reversed(rows):
            for effect in row.get('effects', []):
                if effect.get('task') == tid:
                    return row, effect
        return None, None

    def compute(self, doc, op):
        """Return (new lines, effects, task id) for one op against the current document."""
        kind = op['type']
        today = now().date()
        nl = doc.newline
        if kind == 'add':
            new = op.get('new') or {}
            text = new.get('text', '')
            if not isinstance(text, str) or not text.strip() or len(text) > 20000:
                raise ValueError('task text required')
            tid = new.get('id') if isinstance(new.get('id'), str) and ID.fullmatch(new['id']) else new_id()
            if doc.by_id(tid):
                return list(doc.lines), [], tid
            section = new.get('section', 'queue')
            if section not in ('queue', 'inbox', 'suggested'):
                raise ValueError('unknown section')
            first, _, rest = text.strip('\n').partition('\n')
            first = md.with_id(first.strip(), tid)
            if new.get('parent'):
                parent = self.locate(doc, new['parent'])
                if parent.parent is not None:
                    parent = parent.parent
                sub_indent = parent.indent + 2
                block = md.task_block(first + ('\n' + rest if rest else ''), new.get('state', ' '), sub_indent, nl)
                after = self.locate(doc, new['after'], required=False) if new.get('after') else None
                before_sub = self.locate(doc, new['before'], required=False) if new.get('before') else None
                if after and after.parent is parent:
                    at = after.end
                elif before_sub and before_sub.parent is parent:
                    at = before_sub.start
                elif new.get('at') == 'end':
                    at = parent.end
                else:
                    at = parent.children[0].start if parent.children else parent.end
                lines = md.insert(list(doc.lines), at, block, nl)
            else:
                block = md.task_block(first + ('\n' + rest if rest else ''), new.get('state', ' '), 2, nl)
                after = new.get('after')
                anchor = self.locate(doc, after, required=False) if after else None
                top = (anchor.parent or anchor) if anchor else None
                if top and top.section == section:
                    lines = md.insert(list(doc.lines), top.end, md.reindent(block, 2, top.indent, nl), nl)
                else:
                    lines = self.insert_at(doc, ''.join(block), section, today)
            d2, item = self.reparse_find(lines, tid)
            return lines, [{'task': tid, 'change': 'add', 'after': self.place(d2, item),
                            'expect': {'exists': True}}], tid
        if kind == 'undo':
            return self.compute_undo(doc, op, today)
        item = self.locate(doc, op.get('task'))
        lines, tid = self.ensure_id(list(doc.lines), item, op['task'].get('id'))
        doc, item = self.reparse_find(lines, tid)
        before = self.place(doc, item)
        effects = []

        def done(lines2, change, expect, **extra):
            d2, after_item = self.reparse_find(lines2, tid)
            after = self.place(d2, after_item) if after_item else None
            if after and before['markdown'] == after['markdown'] and before['section'] == after['section'] and \
                    before['group'] == after['group'] and before['prev'] == after['prev'] and \
                    before.get('parent') == after.get('parent'):
                if lines2 == list(self.doc.lines):
                    return lines2, [], tid
            return lines2, [{'task': tid, 'change': change, 'before': before, 'after': after,
                             'expect': expect, **extra}], tid

        if kind == 'state':
            to = op.get('to')
            if to not in (' ', 'x', '.', '>'):
                raise ValueError('unknown state')
            if item.parent is not None:
                # Subtasks stay indented under their parent in @todo.md and move to Done only when their parent does.
                text = item.text
                if 'skip' in item.meta:
                    text = md.SKIP_RE.sub('', text, count=1)
                    if item.meta.get('reason'):
                        text = text[len(item.meta['reason']):].lstrip('. ')
                if item.state == to and text == item.text:
                    return lines, [], tid
                change_name = 'complete' if to == 'x' else 'reopen' if item.state == 'x' or 'skip' in item.meta else 'state'
                return done(md.replace_first_line(lines, item, new_text=text, state=to), change_name, {'state': to})
            last_row, last = self.last_effect(tid)
            recent = last_row and now().timestamp() - dt.datetime.fromisoformat(last_row['time']).timestamp() < REVERT_SECONDS
            unchanged = last and last.get('after') and norm_md(last['after']['markdown']) == norm_md(before['markdown'])
            if to == 'x':
                if item.section == 'done' and item.state == 'x':
                    return lines, [], tid
                was = md.parse(last['before']['markdown']).items if recent and unchanged and last['change'] == 'reopen' else []
                if was and last['before']['section'] == 'done' and was[0].state == 'x' and 'skip' not in was[0].meta:
                    # Unchecked by mistake: put it back where and when it was finished.
                    block = md.replace_first_line(md.split_lines(last['before']['markdown']),
                                                  md.parse(last['before']['markdown']).items[0], state='x')
                    lines2 = md.remove(lines, item)
                    lines2 = self.insert_at(md.parse(''.join(lines2)), ''.join(block), last['before'], today)
                    return done(lines2, 'complete', {'state': 'x', 'section': 'done'}, restored=True)
                if item.section in ('queue', 'inbox', 'suggested', 'other') or item.state != 'x':
                    text = item.text
                    if 'skip' in item.meta:
                        text = md.SKIP_RE.sub('', text, count=1)
                        if item.meta.get('reason'):
                            text = text[len(item.meta['reason']):].lstrip('. ')
                    block = md.split_lines(item.markdown(lines))
                    block = md.replace_first_line(block, md.parse(''.join(block)).items[0], new_text=text, state='x')
                    if item.section == 'done':
                        lines2 = md.replace_first_line(lines, item, new_text=text, state='x')
                    else:
                        lines2 = md.remove(lines, item)
                        lines2 = self.insert_at(md.parse(''.join(lines2)), ''.join(block), 'done', today)
                    return done(lines2, 'complete', {'state': 'x', 'section': 'done'})
            # Unchecking, starting or marking partial.
            if item.section == 'done' or 'skip' in item.meta:
                if recent and unchanged and last['change'] in ('complete', 'skip') and last['before']['section'] != 'done':
                    lines2 = md.remove(lines, item)
                    block = last['before']['markdown']
                    if to != last['before']['state']:
                        bd = md.split_lines(block)
                        block = ''.join(md.replace_first_line(bd, md.parse(block).items[0], state=to))
                    lines2 = self.insert_at(md.parse(''.join(lines2)), block, last['before'], today)
                    return done(lines2, 'reopen', {'state': to}, restored=True)
                text = item.text
                if 'skip' in item.meta:
                    text = md.SKIP_RE.sub('', text, count=1)
                    if item.meta.get('reason'):
                        text = text[len(item.meta['reason']):].lstrip('. ')
                block = md.split_lines(item.markdown(lines))
                block = md.replace_first_line(block, md.parse(''.join(block)).items[0], new_text=text, state=to)
                lines2 = md.remove(lines, item)
                # A reopened task goes back where it was, if that place still exists; otherwise to the top of Queue.
                origin = next((e['before'] for r in reversed(self.history.get(tid, [])) if r.get('kind') == 'op'
                               for e in r.get('effects', []) if e.get('task') == tid and e.get('change') in
                               ('complete', 'skip') and (e.get('before') or {}).get('section') in ('queue', 'inbox')),
                              None)
                lines2 = self.insert_at(md.parse(''.join(lines2)), ''.join(block), origin or 'queue', today)
                return done(lines2, 'reopen', {'state': to})
            if item.state == to:
                return lines, [], tid
            return done(md.replace_first_line(lines, item, state=to), 'state', {'state': to})
        if kind == 'skip':
            if 'skip' in item.meta:
                reason = (op.get('reason') or '').strip().replace('\n', ' ')[:500]
                if 'reason' not in op or reason == item.meta.get('reason', ''):
                    return lines, [], tid
                original = md.SKIP_RE.sub('', md.strip_id(item.text), count=1)
                if item.meta.get('reason'):
                    original = original[len(item.meta['reason']):].lstrip('. ')
                text = f"#{item.meta['skip']} " + (reason.rstrip('.') + '. ' if reason else '') + original
                return done(md.replace_first_line(lines, item, new_text=md.with_id(text, tid)), 'skip-reason',
                            {'skip': True})
            tag = 'DROP' if op.get('tag') == 'DROP' else 'SKIP'
            reason = (op.get('reason') or '').strip().replace('\n', ' ')[:500]
            text = f'#{tag} ' + (reason.rstrip('.') + '. ' if reason else '') + item.text
            state = item.state if item.state in (' ', '.', '>') else ' '
            if item.parent is not None:
                return done(md.replace_first_line(lines, item, new_text=text, state=state), 'skip', {'skip': True})
            block = md.split_lines(item.markdown(lines))
            block = md.replace_first_line(block, md.parse(''.join(block)).items[0], new_text=text, state=state)
            lines2 = md.remove(lines, item)
            lines2 = self.insert_at(md.parse(''.join(lines2)), ''.join(block), 'done', today)
            return done(lines2, 'skip', {'skip': True, 'section': 'done'})
        if kind == 'unskip':
            op = {**op, 'type': 'state', 'to': ' '}
            return self.compute(doc, op)
        if kind == 'edit':
            new_md = op.get('text')
            base_md = op.get('base_text')
            if not isinstance(new_md, str) or not new_md.strip() or len(new_md) > 20000:
                raise ValueError('text required')
            current = self.item_source(item, lines)
            if base_md is not None and norm_md(current) != norm_md(base_md) and norm_md(current) != norm_md(new_md):
                merged = merge3(base_md, current, new_md)
                if merged is None:
                    raise Conflict('This task was also edited elsewhere. Both versions are kept; choose one.')
                new_md = merged
            if norm_md(current) == norm_md(new_md):
                return lines, [], tid
            first, _, rest = new_md.strip('\n').partition('\n')
            _, _, cur_rest = current.strip('\n').partition('\n')
            first = md.with_id(first.strip(), tid)
            if item.children and norm_md(rest) == norm_md(cur_rest):
                return done(md.replace_first_line(lines, item, new_text=first), 'edit', {'markdown': True})
            block = md.task_block(first + ('\n' + rest if rest else ''), item.state, item.indent, nl)
            # Keep any existing subtasks beneath the edited parent task untouched.
            sub_lines = [line for c in item.children for line in lines[c.start:c.end]]
            lines2 = lines[:item.start] + block + sub_lines + lines[item.end:]
            return done(lines2, 'edit', {'markdown': True})
        if kind == 'move':
            if op.get('parent'):
                if item.children:
                    raise Conflict('Promote or move its subtasks first before making this task a subtask.')
                lines2 = md.remove(lines, item)
                d2 = md.parse(''.join(lines2))
                parent = self.locate(d2, op['parent'])
                if parent.parent is not None:
                    parent = parent.parent
                if parent.id == tid:
                    raise Conflict('Choose another task to place this subtask under.')
                sub_indent = parent.indent + 2
                blk = md.reindent(md.split_lines(item.markdown(lines)), item.indent, sub_indent, nl)
                at = None
                if op.get('before'):
                    t = self.locate(d2, op['before'], required=False)
                    if t and t.parent is parent:
                        at = t.start
                if at is None and op.get('after'):
                    t = self.locate(d2, op['after'], required=False)
                    if t and t.parent is parent:
                        at = t.end
                if at is None:
                    at = parent.children[0].start if op.get('at') == 'top' and parent.children else parent.end
                lines2 = md.insert(lines2, at, blk, nl)
                return done(lines2, 'move', {'section': parent.section, 'indent': sub_indent})
            section = op.get('section') or (item.section if item.section in ('queue', 'inbox', 'suggested') else 'queue')
            if section not in ('queue', 'inbox', 'suggested'):
                raise ValueError('unknown section')
            lines2 = md.remove(lines, item)
            d2 = md.parse(''.join(lines2))
            block = item.markdown(lines)
            target = None
            if op.get('before'):
                t = self.locate(d2, op['before'], required=False)
                top = (t.parent or t) if t else None
                if top and top.section == section:
                    blk = md.reindent(md.split_lines(block), item.indent, top.indent, nl)
                    lines2 = md.insert(lines2, top.start, blk, nl)
                    target = top
            if not target and op.get('after'):
                t = self.locate(d2, op['after'], required=False)
                top = (t.parent or t) if t else None
                if top and top.section == section:
                    blk = md.reindent(md.split_lines(block), item.indent, top.indent, nl)
                    lines2 = md.insert(lines2, top.end, blk, nl)
                    target = top
            if not target:
                lines2 = self.insert_at(d2, block, section, today)
            return done(lines2, 'move', {'section': section, 'indent': target.indent if target else 2})
        if kind in ('due', 'priority', 'mention'):
            if kind == 'due':
                text = set_due(item.text, op.get('kind'), op.get('date'), op.get('at'), bool(op.get('estimated')),
                               self.capture_of(tid, item))
            elif kind == 'priority':
                text = set_priority(item.text, op.get('priority'))
            else:
                text = set_mention(item.text, op.get('add'), op.get('remove'))
            if text == item.text:
                return lines, [], tid
            return done(md.replace_first_line(lines, item, new_text=text), kind, {'markdown': True})
        if kind in ('schedule', 'deadline', 'delegate', 'keep'):
            text = item.text
            if kind == 'schedule':
                text = set_phrase(text, md.ON_RE, op.get('on'), op.get('at'), 'On')
            elif kind == 'deadline':
                text = set_phrase(text, md.BY_RE, op.get('by'), None, 'By', estimated=op.get('estimated'))
            elif kind == 'delegate':
                agent = op.get('agent')
                if agent and agent not in self.agents:
                    raise ValueError('unknown agent')
                for a in self.agents:
                    text = re.sub(r'\s?@' + a + r'\b', '', text)
                if agent:
                    text = insert_after_prefix(text, f'@{agent} ')
            elif kind == 'keep':
                if 'KEEP' in item.meta.get('tags', []):
                    return lines, [], tid
                text = md.ID_RE.sub('', text).rstrip() + ' #KEEP' + (f' <!-- id:{tid} -->')
            if text == item.text:
                return lines, [], tid
            return done(md.replace_first_line(lines, item, new_text=text), kind, {'markdown': True})
        if kind == 'delete':
            lines2 = md.remove(lines, item)
            return lines2, [{'task': tid, 'change': 'delete', 'before': before, 'after': None,
                             'expect': {'exists': False}}], tid
        if kind == 'accept':
            if item.section != 'suggested':
                return lines, [], tid
            block = item.markdown(lines)
            if op.get('text'):
                first, _, rest = op['text'].strip('\n').partition('\n')
                block = ''.join(md.task_block(md.with_id(first.strip(), tid) + ('\n' + rest if rest else ''),
                                              item.state, item.indent, nl))
            lines2 = md.remove(lines, item)
            lines2 = self.insert_at(md.parse(''.join(lines2)), block, 'queue', today)
            return done(lines2, 'accept', {'section': 'queue'})
        if kind == 'reject':
            return self.compute(doc, {**op, 'type': 'skip', 'task': {'id': tid}})
        raise ValueError('unsupported op')

    def capture_of(self, tid, item):
        """The date a task was captured, from its text or its history, so clearing a due date can restore it."""
        texts = [item.text] + [((e.get(k) or {}).get('markdown') or '') for r in self.history.get(tid, [])
                               if r.get('kind') == 'op' for e in r.get('effects', []) for k in ('before', 'after')]
        for text in texts:
            first = md.split_lines(text)[0] if text else ''
            m = md.ITEM_RE.match(first)
            body = md.SKIP_RE.sub('', m[3] if m else first)
            body = re.sub(r'^P[0-3]: ', '', body)
            if c := re.match(r'^(?:[^\w\s]{1,3} )?' + md.DATE + r'\.', body):
                if d := md.parse_date(c[1], c[2], c[3]):
                    return d.isoformat()
        return None

    def item_source(self, item, lines):
        """An item as the editor shows it: first line text (no box, no ID) and details relative to the item."""
        body = item.own_lines(lines)
        rel = ''.join(line[item.indent + 2:] if line.startswith(' ' * (item.indent + 2)) else line.lstrip(' ')
                      for line in body)
        return md.strip_id(item.text) + ('\n' + rel.rstrip('\n') if rel.strip() else '')

    def compute_undo(self, doc, op, today):
        target = self.ops.get(op.get('target'))
        if not target or target.get('status') != 'applied':
            return list(doc.lines), [], None
        lines = list(doc.lines)
        effects = []
        for effect in target.get('effects', []):
            tid = effect.get('task')
            found = doc.by_id(tid) if tid else []
            if effect.get('after') is None:
                # Deleted: put it back.
                if found:
                    continue
                lines = self.insert_at(md.parse(''.join(lines)), effect['before']['markdown'], effect['before'], today)
                d2, item = self.reparse_find(lines, tid)
                effects.append({'task': tid, 'change': 'restore', 'before': None, 'after': self.place(d2, item),
                                'expect': {'exists': True}})
                continue
            if len(found) != 1:
                raise Conflict('The task is no longer in @todo.md, so it cannot be undone here.')
            item = found[0]
            d = md.parse(''.join(lines))
            item = d.by_id(tid)[0]
            if norm_md(item.markdown(d.lines)) != norm_md(effect['after']['markdown']) or item.section != effect['after']['section']:
                raise Conflict('This task changed after that action, so Undo would overwrite the newer change.')
            lines = md.remove(list(d.lines), item)
            if effect.get('before') is None:
                effects.append({'task': tid, 'change': 'delete', 'before': self.place(d, item), 'after': None,
                                'expect': {'exists': False}})
                continue
            lines = self.insert_at(md.parse(''.join(lines)), effect['before']['markdown'], effect['before'], today)
            d2, again = self.reparse_find(lines, tid)
            effects.append({'task': tid, 'change': 'undo', 'before': effect['after'], 'after': self.place(d2, again),
                            'expect': {'markdown': True}})
        return lines, effects, effects[0]['task'] if effects else None

    def apply_meta(self, op, device, who):
        kind = op['type']
        row = {'kind': 'op', 'op': op, 'device': device, 'who': who, 'status': 'applied', 'rev': self.rev}
        resolution = []
        if kind == 'habit':
            if not TOKEN.fullmatch(str(op.get('habit', ''))) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}', str(op.get('date'))):
                return {'id': op['id'], 'status': 'invalid', 'error': 'habit and date required'}
            op['done'] = bool(op.get('done', True))
        elif kind == 'prefs':
            prefs = op.get('prefs')
            if not isinstance(prefs, dict) or set(prefs) - set(self.prefs):
                return {'id': op['id'], 'status': 'invalid', 'error': 'unknown preference'}
        elif kind == 'resolve':
            cid = op.get('conflict')
            conflict = self.conflicts.get(cid) if isinstance(cid, str) else None
            if not conflict:
                if any(op.get('original') in c.get('ops', []) for c in self.conflicts.values()):
                    return {'id': op['id'], 'status': 'conflict', 'error': 'Review this change in the latest notice.'}
                row['status'] = 'noop'
            else:
                try:
                    if conflict['type'] == 'overwritten' and 'original' in op:
                        result = self.review_overwrite(conflict, op)
                        if result is None:
                            return {'id': op['id'], 'status': 'noop', 'rev': self.rev}
                        row['effects'], row['task'] = result
                    else:
                        self.resolve(conflict, op.get('choice'), op)
                except (Conflict, ReadOnly, ValueError, TypeError, KeyError) as error:
                    return {'id': op['id'], 'status': 'conflict', 'error': str(error)}
                resolution.append({'kind': 'resolve', 'conflict': cid, 'original': op.get('original'),
                                   'choice': op.get('choice'), 'device': device})
        elif kind in ('check', 'reset'):
            try:
                self.toggle_list(op)
            except (Conflict, ValueError) as error:
                return {'id': op['id'], 'status': 'conflict', 'error': str(error)}
        row['rev'] = self.rev
        self.append([row, *resolution])
        return {'id': op['id'], 'status': row['status'], 'rev': self.rev}

    # ------------------------------------------------------------ reconciliation

    def check_watch(self):
        """An external save may have undone an acknowledged operation. Settle the clear cases visibly (auto_verdict); raise
        a notice for the rest."""
        doc = self.doc
        cutoff = now().timestamp() - WATCH_SECONDS
        keep, lost = [], []
        latest = {}
        for w in self.watch:
            latest[w['task']] = w
        for w in self.watch:
            if dt.datetime.fromisoformat(w['time']).timestamp() < cutoff:
                continue
            keep.append(w)
            if latest.get(w['task']) is not w or w['op'] in self.noticed_ops:
                continue
            found = doc.by_id(w['task'])
            exp = w['expect']
            ok = True
            if exp.get('exists') is False:
                ok = not found
            elif not found:
                # The ID comment may be gone with the line intact: look for the old text.
                before = (w.get('before') or {}).get('markdown')
                ok = False
                if before:
                    fp = md.fingerprint(md.ITEM_RE.match(md.split_lines(before)[0])[3])
                    if any(i.fp == fp for i in doc.items):
                        ok = False
            else:
                item = found[0]
                if 'state' in exp and item.state != exp['state']:
                    ok = False
                if exp.get('section') and item.section != exp['section']:
                    ok = False
                if exp.get('skip') and 'skip' not in item.meta:
                    ok = False
                if 'indent' in exp and item.indent != exp['indent']:
                    ok = False
            if not ok:
                lost.append(w)
        self.watch = keep
        lost = [w for w in lost if not self.auto_resolve(w)]
        if lost:
            # One open notice at a time: a newer overwrite absorbs earlier unresolved ones.
            older = [c for c in self.conflicts.values() if c.get('type') == 'overwritten']
            ops = list(dict.fromkeys([o for c in older for o in c.get('ops', [])] + [w['op'] for w in lost]))
            tasks = list(dict.fromkeys([t for c in older for t in c.get('tasks', [])] + [w['task'] for w in lost]))
            for c in older:
                self.append([{'kind': 'resolve', 'conflict': c['conflict'], 'choice': 'superseded'}])
            cid = 'lost-' + digest(self.rev + ','.join(ops))
            if cid not in self.conflicts:
                self.append([{'kind': 'conflict', 'conflict': cid, 'type': 'overwritten', 'rev': self.rev,
                              'ops': ops, 'tasks': tasks,
                              'message': f'An external save undid {len(ops)} change(s) made in the app. Reapply them, '
                                         'or keep the file as it is.'}])

    def watched_item(self, w):
        """The task a watched change applied to, as the file has it now: by ID, else by its earlier text."""
        found = self.doc.by_id(w['task'])
        if len(found) == 1:
            return found[0]
        if found:
            return None
        fps = {fp_of_markdown((w.get(k) or {}).get('markdown')) for k in ('before', 'after')} - {None}
        same = [i for i in self.doc.items if i.fp in fps and i.id in (None, w['task'])]
        return same[0] if len(same) == 1 else None

    def auto_verdict(self, w):
        """How a change undone by an external save resolves on its own, or None when it needs a person.
        reapply: the file has the task exactly as it was before the app change (a stale editor buffer).
        keep: the file has the task done or skipped and the app change had not (someone finished it since)."""
        row = self.ops.get(w['op'])
        before, after = w.get('before'), w.get('after')
        if not row or len(row.get('effects', [])) != 1 or row['op'].get('type') in ('delete', 'undo') or not after:
            return None, '', None
        item = self.watched_item(w)
        if item is None:
            return None, '', None
        now_md = item.markdown(self.doc.lines)
        if before and md.strip_id(now_md).rstrip() == md.strip_id(before['markdown']).rstrip() and \
                (item.section, item.group, item.month) == (before['section'], before['group'], before['month']):
            if row.get('who') == 'reapply':
                return None, '', None  # applied again once already and undone again: someone may mean it
            return 'reapply', 'The file had an older copy of this task, so the app change was applied again.', item
        if progress(now_md) == 3 and progress(after['markdown']) < 3:
            return 'keep', f'The file has this task {state_word(now_md)}, which is newer than the app change ' \
                           f'({state_word(after["markdown"])}), so the file was kept.', item
        return None, '', None

    def auto_resolve(self, w):
        """Settle a change an external save undid when the answer is clear. True if settled."""
        verdict, why, item = self.auto_verdict(w)
        if not verdict:
            return False
        file_version = {**self.place(self.doc, item), 'line': item.start + 1}
        if verdict == 'reapply':
            row = self.ops[w['op']]
            again = {**row['op'], 'id': f"{w['op']}-a{digest(self.rev)[:4]}"}
            try:
                result = self.apply_one(again, row.get('device', ''), 'reapply')
            except ReadOnly:
                return False
            if result['status'] not in ('applied', 'noop'):
                return False
        self.append([{'kind': 'auto', 'op': w['op'], 'task': w['task'], 'choice': verdict, 'summary': why,
                      'action': self.ops[w['op']]['op'].get('type'), 'app': w.get('after'), 'file': file_version,
                      'rev': self.rev}])
        return True

    def review_overwrite(self, conflict, op):
        """Apply one reviewed change against exactly the file the user compared."""
        original, choice = op['original'], op.get('choice')
        if original not in conflict.get('ops', []):
            return None
        if op.get('base') != self.rev:
            raise Conflict('@todo.md changed. Review the latest file before applying this decision.')
        if choice == 'keep':
            return [], None
        row = self.ops.get(original)
        if not row:
            raise Conflict('The journal entry for this app change is unavailable.')
        if choice == 'reapply':
            lines, effects, tid = self.compute(self.doc, row['op'])
        elif choice in ('restore', 'replace'):
            lines, effects, tid = self.review_markdown(row, op)
        else:
            raise Conflict('Choose how to resolve this change.')
        if lines != self.doc.lines and not self.write(''.join(lines), self.raw):
            self.stat = None
            raise Conflict('@todo.md changed. Review the latest file before applying this decision.')
        return effects, tid

    def review_markdown(self, row, op):
        doc = self.doc
        restoring = op['choice'] == 'restore'
        recorded = row.get('effects', [])
        if len(recorded) != 1:
            raise Conflict('Use the original action or keep the file for this change.')
        effect = recorded[0]
        text = op.get('markdown')
        if not isinstance(text, str) or len(text) > 100000:
            raise Conflict('Enter the Markdown for one task.')
        block = md.parse(text)
        tasks = [t for t in block.tasks() if t.parent is None]
        if len(tasks) != 1 or tasks[0].start != 0 or any(line.strip() for line in block.lines[tasks[0].end:]):
            raise Conflict('Enter one checkbox task, with its detail lines indented beneath it.')
        task = tasks[0]
        item = None
        tid = effect['task']
        if restoring:
            if doc.by_id(tid):
                raise Conflict('This task already exists. Select the current task to replace it.')
        else:
            line = op.get('line')
            item = next((i for i in doc.tasks() if i.start + 1 == line), None) if type(line) is int else None
            if item is None:
                raise Conflict('Select a task in the current file to replace.')
            tid = item.id or (new_id() if doc.by_id(tid) else tid)
            if item.id and len(doc.by_id(item.id)) != 1:
                raise Conflict('The selected task has a duplicate ID in @todo.md.')
        title = md.strip_id(task.text).strip()
        if not title or '<!-- id:' in title:
            raise Conflict('Enter a task title and remove any malformed ID comment.')
        block_lines = md.replace_first_line(block.lines[:task.end], task, md.with_id(title, tid))
        block_lines = [line.rstrip('\r\n') + doc.newline for line in block_lines]
        if item:
            updated = md.reindent(block_lines, task.indent, item.indent, doc.newline)
            lines = doc.lines[:item.start] + updated + doc.lines[item.end:]
        else:
            place = effect.get('after') or effect.get('before') or 'queue'
            lines = self.insert_at(doc, ''.join(block_lines), place, now().date())
        result, added = self.reparse_find(lines, tid)
        if not added or added.state is None:
            raise Conflict('The edited Markdown did not produce a task in @todo.md.')
        return lines, [{'task': tid, 'change': 'restore' if restoring else 'edit',
                        'before': self.place(doc, item) if item else None, 'after': self.place(result, added),
                        'expect': {'markdown': True}}], tid

    def resolve(self, conflict, choice, op):
        kind = conflict.get('type')
        if kind == 'overwritten' and choice == 'reapply':
            for oid in conflict.get('ops', []):
                row = self.ops.get(oid)
                if row:
                    again = {**row['op'], 'id': f"{oid}-r{digest(self.rev)[:4]}"}
                    result = self.apply_one(again, row.get('device', ''), 'reapply')
                    if result['status'] not in ('applied', 'noop'):
                        raise Conflict(result.get('error') or 'Could not reapply')
        elif kind == 'shrunk':
            if choice == 'restore':
                text = self.load_snapshot(conflict.get('restore', ''))
                if not text:
                    raise Conflict('That snapshot is unavailable')
                self.readonly = ''
                current, _ = self.read_file()
                self.conflicts.pop(conflict['conflict'], None)
                if not self.write(text, current):
                    raise Conflict('@todo.md changed; try again')
            elif choice == 'confirm':
                self.conflicts.pop(conflict['conflict'], None)
                self.readonly = ''
        elif kind == 'dropbox-copy' and choice == 'archive':
            path = Path(conflict['path'])
            if path.exists():
                dest = self.root / 'conflicts' / f"{now():%Y%m%d-%H%M%S}-{path.name}"
                dest.parent.mkdir(exist_ok=True)
                os.replace(path, dest)
        elif kind == 'edit' and choice in ('mine', 'theirs'):
            pass

    # ------------------------------------------------------------ views

    def state(self):
        with self.lock:
            self.refresh()
            doc = self.doc
            today = now().date()
            items = [md.item_json(i, doc.lines, today) for i in doc.items if i.state is not None or i.section in ('queue', 'inbox', 'suggested')]
            for item in items:
                if item['id'] and item['id'] in self.claims:
                    claim = self.claims[item['id']]
                    if dt.datetime.fromisoformat(claim['until']).timestamp() > now().timestamp():
                        item['claim'] = {k: claim[k] for k in ('agent', 'run', 'until')}
                if item['id']:
                    runs = [r for r in self.runs.values() if r.get('task') == item['id']]
                    if runs:
                        last = max(runs, key=lambda r: r.get('seq', 0))
                        item['run'] = {k: last.get(k) for k in ('run', 'agent', 'status', 'summary', 'url', 'time')}
            return {'rev': self.rev, 'version': f'{self.rev}:{self.seq}', 'writes': self.writes and not self.readonly,
                    'readonly': self.readonly, 'settling': not self.settled(),
                    'items': items, 'conflicts': [self.conflict_json(c) for c in self.conflicts.values()],
                    'autos': [{k: a.get(k) for k in ('seq', 'time', 'op', 'task', 'choice', 'summary', 'action', 'app', 'file')}
                              for a in self.autos[-20:][::-1]
                              if now().timestamp() - dt.datetime.fromisoformat(a['time']).timestamp() < WATCH_SECONDS],
                    'today': today.isoformat(), 'now': iso(), 'prefs': self.prefs, 'revert_seconds': REVERT_SECONDS,
                    'agents': self.agents, 'habits': self.habit_state(today), 'lists': self.list_state(),
                    'notifications': self.notifications[-50:][::-1], 'runs': self.recent_runs()}

    def conflict_json(self, c):
        data = {k: c.get(k) for k in ('conflict', 'type', 'message', 'diff', 'tasks', 'time', 'path', 'mine', 'theirs',
                                      'run', 'url')}
        if c['type'] == 'overwritten':
            data['changes'] = [self.overwrite_change(c, oid) for oid in c.get('ops', [])]
            count = len(data['changes'])
            data['message'] = 'Review 1 app change after an external save.' if count == 1 else \
                f'Review {count} app changes after an external save.'
        return data

    @lru_cache(maxsize=64)
    def last_seen_task(self, rev, seq, tid):
        """Follow the saved file through external edits to the last version with this ID."""
        # Startup and app writes can break the chain. In those cases the journal's app version is still available.
        for _ in range(64):
            text = self.load_snapshot(rev)
            if text:
                doc = md.parse(text)
                found = doc.by_id(tid)
                if len(found) == 1:
                    return self.place(doc, found[0])
            observed = next((r for r in reversed(self.observed.get(rev, [])) if r['seq'] < seq), None)
            if observed is None:
                return None
            rev, seq = observed['from'], observed['seq']
        return None

    def overwrite_change(self, c, oid):
        row = self.ops.get(oid, {})
        effects = row.get('effects', [])
        tid = row.get('task') or next((effect['task'] for effect in effects), None)
        effect = next((effect for effect in effects if effect['task'] == tid), {})
        before, after = effect.get('before'), effect.get('after')
        last = self.last_seen_task(c['rev'], c['seq'], tid) if tid else None
        versions = [v['markdown'] for v in (before, after, last) if v]
        fingerprints = {fp_of_markdown(v) for v in versions}
        urls = {url.rstrip('.,:;!?') for v in versions for url in TASK_LINK.findall(v)}
        current = []
        for item in self.doc.tasks():
            if tid and item.id == tid:
                match = 'Same task ID'
            elif item.fp in fingerprints:
                match = 'Same task text'
            elif urls and urls.intersection(url.rstrip('.,:;!?') for url in TASK_LINK.findall(item.markdown(self.doc.lines))):
                match = 'Shared link'
            else:
                continue
            current.append({**self.place(self.doc, item), 'line': item.start + 1, 'id': item.id, 'match': match})
        previous_retry = next((r.get('error') for r in reversed(self.history.get(tid, []))
                               if r.get('who') == 'reapply' and r['op']['id'].startswith(oid + '-r')), None)
        same = [v for v in current if v['match'] == 'Same task ID'] or [v for v in current if v['match'] == 'Same task text']
        file_version = same[0] if len(same) == 1 else None
        return {'op': oid, 'task': tid, 'action': row.get('op', {}).get('type'), 'time': row.get('time'),
                'before': before, 'after': after, 'last_seen': last, 'current': current, 'file': file_version,
                'recommend': self.recommend(row, after, file_version),
                'retry_error': previous_retry, 'manual': len(effects) == 1}

    def recommend(self, row, after, file_version):
        """The one choice the app suggests for a change it could not settle on its own."""
        op = row.get('op', {})
        if file_version is None:
            if after and len(row.get('effects', [])) == 1 and op.get('type') != 'delete':
                return {'choice': 'restore', 'label': 'Put it back', 'why': 'The task is missing from the file.'}
            return {'choice': 'keep', 'label': 'Keep the file', 'why': 'The task is missing from the file.'}
        try:
            lines, effects, _ = self.compute(self.doc, op)
        except (Conflict, ValueError, TypeError, KeyError):
            lines, effects = self.doc.lines, []
        if effects and lines != self.doc.lines:
            result = next((e['after'] for e in effects if e.get('after')), None)
            return {'choice': 'reapply', 'label': action_label(op),
                    'why': 'The file has the task, and your change still applies to it. '
                           'This keeps the text in the file and applies your change to it.', 'result': result}
        return {'choice': 'keep', 'label': 'Keep the file', 'why': 'The file already has what your change did.'}

    def recent_runs(self):
        return sorted(self.runs.values(), key=lambda r: -r.get('seq', 0))[:40]

    def task_history(self, tid):
        rows = []
        # A state change reversed within seconds is sent as a quiet undo: neither shows in the history.
        trail = self.history.get(tid, [])
        hidden = {x for row in trail if row.get('kind') == 'op' and row['op'].get('type') == 'undo' and row['op'].get('quiet')
                  and row.get('status') == 'applied' for x in (row['op']['id'], row['op'].get('target'))}
        for row in trail:
            if row.get('kind') == 'op' and row['op']['id'] in hidden:
                continue
            if row.get('kind') == 'op':
                eff = next((e for e in row.get('effects', []) if e.get('task') == tid), {})
                rows.append({'time': row['time'], 'type': row['op']['type'], 'change': eff.get('change'),
                             'status': row.get('status'), 'device': row.get('device'), 'who': row.get('who'),
                             'op': row['op']['id'], 'error': row.get('error'),
                             'before': (eff.get('before') or {}).get('markdown'), 'after': (eff.get('after') or {}).get('markdown')})
            else:
                rows.append({k: row.get(k) for k in ('time', 'kind', 'status', 'agent', 'summary', 'url', 'run')})
        return rows

    def search_archive(self, query, limit=200):
        words = [w.lower() for w in query.split() if w]
        if not words:
            return []
        try:
            text = self.archive.read_text(encoding='utf-8')
        except OSError:
            return []
        doc = md.parse(text)
        out = []
        for item in doc.items:
            p_text = item.parent.text if item.parent else ''
            hay = (item.text + ' ' + ''.join(item.own_lines(doc.lines)) + ' ' + p_text).lower()
            if all(w in hay for w in words):
                data = md.item_json(item, doc.lines)
                data['archive'] = True
                data['key'] = 'archive:' + str(item.start + 1)
                out.append(data)
                if len(out) >= limit:
                    break
        return out

    # ------------------------------------------------------------ habits and lists

    def habit_defs(self):
        """habits.md: '- Name. Daily.' / '- Name. Weekly on Sat.' / '- Name. Every 3 days.' Unknown text = daily."""
        try:
            text = self.habits_path.read_text(encoding='utf-8')
        except OSError:
            return []
        out = []
        for line in text.splitlines():
            m = re.match(r'^- (?:\[[ x]\] )?(.+?)\s*$', line)
            if not m:
                continue
            body = md.strip_id(m[1])
            idm = md.ID_RE.search(m[1])
            name, _, rule = body.partition('. ')
            rule = rule.strip().rstrip('.').lower()
            hid = idm[1] if idm else re.sub(r'[^a-z0-9]+', '-', name.lower()).strip('-')[:40]
            out.append({'id': hid, 'name': name.strip().rstrip('.'), 'rule': rule or 'daily'})
        return out

    def habit_due(self, habit, date):
        rule = habit['rule']
        days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
        if rule.startswith('weekly'):
            m = re.search(r'on (\w{3})', rule)
            return days[date.weekday()] == (m[1] if m else 'sat')
        if m := re.match(r'every (\d+) days', rule):
            return date.toordinal() % int(m[1]) == 0
        return True

    def habit_state(self, today):
        out = []
        for habit in self.habit_defs():
            days = []
            for back in range(13, -1, -1):
                date = today - dt.timedelta(days=back)
                row = self.habits.get((habit['id'], date.isoformat()))
                days.append({'date': date.isoformat(), 'due': self.habit_due(habit, date),
                             'done': bool(row and row['op'].get('done'))})
            out.append({**habit, 'days': days, 'today': days[-1]})
        return out

    def list_files(self):
        files = {}
        try:
            text = self.lists_path.read_text(encoding='utf-8')
            files['checklists'] = (self.lists_path, text)
        except OSError:
            pass
        for name, path in self.extra_lists.items():
            try:
                files[name] = (path, path.read_text(encoding='utf-8'))
            except OSError:
                pass
        return files

    @staticmethod
    def list_items(text):
        """Every list line is its own item, nested ones too, so checklist sub-items tick independently."""
        out, seen = [], {}
        heading = ''
        for number, line in enumerate(text.splitlines(), 1):
            if hm := md.HEADING_RE.match(line):
                heading = hm[2] if len(hm[1]) == 2 else heading
                continue
            m = re.match(r'^(\s*)- (?:\[([ x.>])\] )?(.*)$', line)
            if not m:
                continue
            fp = md.fingerprint(m[3])
            seen[fp] = seen.get(fp, 0) + 1
            out.append({'line': number, 'fp': fp + (f'-{seen[fp]}' if seen[fp] > 1 else ''), 'state': m[2],
                        'text': md.strip_id(m[3]), 'depth': len(m[1]) // 2, 'heading': heading})
        return out

    def list_state(self):
        out = []
        for name, (path, text) in self.list_files().items():
            rows = self.list_items(text)
            if name == 'checklists':
                for heading in dict.fromkeys(r['heading'] for r in rows if r['heading']):
                    out.append({'list': heading, 'file': name, 'editable': True, 'reset': True,
                                'items': [r for r in rows if r['heading'] == heading]})
            else:
                out.append({'list': name, 'file': name, 'editable': name == 'Weekly tasks', 'reset': name == 'Weekly tasks',
                            'path': str(path), 'items': rows})
        return out

    def toggle_list(self, op):
        files = self.list_files()
        name = op.get('file')
        if name not in files or name == 'Agent queue':
            raise ValueError('unknown list')
        path, text = files[name]
        lines = text.splitlines(keepends=True)
        rows = self.list_items(text)
        if op['type'] == 'check':
            found = [r for r in rows if r['fp'] == op.get('fp') and r['state'] is not None]
            if len(found) != 1:
                raise Conflict('That checklist item changed; reload and try again.')
            targets = [(found[0], 'x' if op.get('done', True) else ' ')]
        else:
            targets = [(r, ' ') for r in rows if r['state'] in ('x', '.') and
                       (name != 'checklists' or r['heading'] == op.get('list'))]
        for row, state in targets:
            i = row['line'] - 1
            lines[i] = re.sub(r'^(\s*- )\[[ x.>]\]', lambda m: f'{m[1]}[{state}]', lines[i], count=1)
        new = ''.join(lines)
        if new == text:
            return
        if path.read_text(encoding='utf-8') != text:
            raise Conflict('The list file changed; reload and try again.')
        temp = path.with_name('~todo-list.tmp')
        temp.write_bytes(new.encode('utf-8'))
        os.replace(temp, path)

    # ------------------------------------------------------------ agents

    def ready(self, agent=None):
        """Accepted Queue tasks an agent may take: tagged for it, open, unexpired, not deferred, unclaimed, not failed unchanged."""
        with self.lock:
            self.refresh()
            today = now().date()
            out = []
            for item in self.doc.items:
                if item.section != 'queue' or not md.is_open(item):
                    continue
                agents = item.meta.get('agents', [])
                if not agents or (agent and agent not in agents) or md.expired(item, today) or md.deferred(item, today):
                    continue
                if item.id and self.active_claim(item.id):
                    continue
                last = self.last_run(item.id) if item.id else None
                if last and last.get('status') in ('failed', 'blocked', 'review', 'handoff', 'partial') and \
                        last.get('fp') == item.fp:
                    continue
                data = md.item_json(item, self.doc.lines, today)
                data['external'] = bool(EXTERNAL.search(md.strip_id(item.text)))
                data['score'] = urgency(item, today)
                data['rev'] = self.rev
                out.append(data)
            out.sort(key=lambda d: -d['score'])
            return out

    def active_claim(self, tid):
        claim = self.claims.get(tid)
        if claim and dt.datetime.fromisoformat(claim['until']).timestamp() > now().timestamp():
            return claim
        return None

    def last_run(self, tid):
        runs = [r for r in self.runs.values() if r.get('task') == tid]
        return max(runs, key=lambda r: r.get('seq', 0)) if runs else None

    def claim(self, ref, agent, lease=LEASE_SECONDS):
        self.wait_settled()
        with self.lock:
            self.refresh()
            item = self.locate(self.doc, ref)
            if item.section != 'queue' or not md.is_open(item):
                raise Conflict('Only open, accepted Queue tasks can be claimed')
            if agent not in item.meta.get('agents', []):
                raise Conflict(f'This task is not assigned to @{agent}')
            if item.id and self.active_claim(item.id):
                raise Conflict(f"Already claimed by {self.claims[item.id]['agent']}")
            lines, tid = self.ensure_id(list(self.doc.lines), item, None)
            if lines != self.doc.lines:
                if not self.write(''.join(lines), self.raw):
                    raise Conflict('@todo.md changed; retry the claim')
            doc, item = self.reparse_find(self.doc.lines, tid)
            run = 'r' + now().strftime('%Y%m%d%H%M%S') + new_id()[:3]
            until = iso(now() + dt.timedelta(seconds=lease))
            self.append([{'kind': 'claim', 'task': tid, 'agent': agent, 'run': run, 'until': until, 'fp': item.fp,
                          'rev': self.rev}])
            self.append([{'kind': 'run', 'run': run, 'task': tid, 'agent': agent, 'status': 'running', 'fp': item.fp,
                          'text': md.strip_id(item.text), 'started': iso()}])
            return {'task': md.item_json(item, doc.lines), 'run': run, 'until': until, 'rev': self.rev}

    def report(self, run, status, data):
        """Record progress or a result. Completion needs passing verification and no external side effect pending."""
        self.wait_settled()
        with self.lock:
            self.refresh()
            current = self.runs.get(run)
            if not current:
                raise ValueError('unknown run')
            if status not in ('running', 'done', 'partial', 'blocked', 'failed', 'review', 'handoff'):
                raise ValueError('unknown status')
            tid = current['task']
            found = self.doc.by_id(tid)
            row = {'kind': 'run', 'run': run, 'task': tid, 'agent': current['agent'], 'status': status,
                   **{k: data.get(k) for k in ('summary', 'evidence', 'artifacts', 'remaining', 'url', 'verification',
                                               'branch') if data.get(k) is not None}}
            if status == 'done':
                verification = data.get('verification') or {}
                if verification.get('passed') is not True or not data.get('evidence'):
                    status = row['status'] = 'review'
                    row['note'] = 'Completion requires passing verification and evidence; left for review.'
                elif found and EXTERNAL.search(md.strip_id(found[0].text)):
                    status = row['status'] = 'review'
                    row['note'] = 'This task implies an external action that agents may not take; left for review.'
            if status in ('running',) and found:
                self.append([{'kind': 'claim', 'task': tid, 'agent': current['agent'], 'run': run,
                              'until': iso(now() + dt.timedelta(seconds=LEASE_SECONDS)), 'fp': found[0].fp}])
            if status != 'running':
                summary = (data.get('summary') or status).replace('\n', ' ').strip()[:400]
                link = data.get('url') or ''
                note = f"#RESULT @{current['agent']} {md.fmt_date(now().date())}: {summary}" + (f' {link}' if link else '')
                item = found[0] if found else None
                if not item:
                    fp = (self.claims.get(tid) or {}).get('fp') or current.get('fp') or self.id_fp.get(tid)
                    try:
                        item = self.locate(self.doc, {'id': tid, 'fp': fp}, required=False)
                    except Conflict:
                        item = None
                if item:
                    error = self.deliver_result(run, current, item, status, note)
                    if error:
                        row['note'] = (row.get('note', '') + ' ' + error).strip()
                else:
                    # Never drop a result: keep it visible and retry once the task can be found again.
                    self.append([{'kind': 'conflict', 'conflict': 'result-' + run, 'type': 'result', 'run': run,
                                  'task': tid, 'fp': (self.claims.get(tid) or {}).get('fp') or current.get('fp'),
                                  'status': status, 'note': note, 'url': link, 'tasks': [tid],
                                  'message': f"@{current['agent']}'s result could not be added to its task, which "
                                             'changed or lost its ID. It is retried automatically; the result is '
                                             'saved.'}])
                    row['note'] = (row.get('note', '') + ' Result pending: task not found.').strip()
            self.append([row])
            if status != 'running':
                self.append([{'kind': 'release', 'task': tid, 'run': run}])
            return {'run': run, 'status': status, 'note': row.get('note'), 'rev': self.rev}

    def deliver_result(self, run, current, item, status, note):
        tid = item.id or current['task']
        ref = {'id': item.id} if item.id else {'id': current['task'], 'fp': item.fp}
        ops = [{'id': f'{run}-{status}-note', 'type': 'edit', 'task': ref,
                'text': self.item_source(item, self.doc.lines) + '\n- ' + note}]
        if status == 'done':
            ops.append({'id': f'{run}-done', 'type': 'state', 'to': 'x', 'task': {'id': tid}})
        elif status in ('partial', 'review', 'handoff') and item.state == ' ':
            ops.append({'id': f'{run}-{status}', 'type': 'state', 'to': '.' if status != 'handoff' else '>',
                        'task': {'id': tid}})
        errors = []
        for op in ops:
            result = self.apply_one(op, current['agent'], 'agent')
            if result['status'] not in ('applied', 'noop'):
                errors.append(result.get('error') or result['status'])
        return ' '.join(errors)

    def suggest(self, data, who='agent'):
        """Pending-actions and agents submit proposals into Suggested. Accepting them is always the user's call."""
        kind = data.get('kind', 'new')
        if kind not in ('new', 'edit', 'close', 'skip', 'merge'):
            raise ValueError('unknown suggestion kind')
        text = (data.get('text') or '').strip()
        evidence = (data.get('evidence') or '').strip()
        if not text:
            raise ValueError('text required')
        if kind != 'new':
            target = data.get('target') or {}
            with self.lock:
                self.refresh()
                item = self.locate(self.doc, target)
            label = {'edit': 'Edit', 'close': 'Close', 'skip': 'Skip', 'merge': 'Merge'}[kind]
            text = f'#PROPOSE {label}: "{md.strip_id(item.text)[:80]}" → {text}'
        if not re.match(r'^P[0-3]: ', text):
            text = f"P{int(data.get('priority', 2))}: " + text
        body = '\n'.join(f'- {line}' for line in evidence.splitlines() if line.strip())
        sid = new_id()
        op = {'id': data.get('op') or f'sg-{sid}', 'type': 'add',
              'new': {'id': sid, 'text': text + ('\n' + body if body else ''), 'section': 'suggested'}}
        result = self.apply([op], who, 'agent')[0]
        if result['status'] in ('applied', 'noop') and not result.get('duplicate'):
            self.append([{'kind': 'suggest', 'task': result.get('task') or sid, 'source': data.get('source', who),
                          'suggestion': kind, 'target': data.get('target'), 'target_rev': data.get('target_rev'),
                          'evidence': evidence}])
        return result

    def stats(self):
        """Outcome counts for pending-actions to learn from."""
        out = {'suggested': 0, 'accepted': 0, 'rejected': 0, 'completed_after_accept': 0, 'reasons': [], 'sources': {}}
        accepted = set()
        for tid, row in self.suggestions.items():
            out['suggested'] += 1
            src = out['sources'].setdefault(row.get('source', '?'), {'suggested': 0, 'accepted': 0, 'rejected': 0})
            src['suggested'] += 1
            for h in self.history.get(tid, []):
                if h.get('kind') != 'op' or h.get('status') != 'applied':
                    continue
                t = h['op']['type']
                if t == 'accept':
                    out['accepted'] += 1
                    src['accepted'] += 1
                    accepted.add(tid)
                elif t in ('reject', 'skip') and tid not in accepted:
                    out['rejected'] += 1
                    src['rejected'] += 1
                    out['reasons'].append({'task': tid, 'reason': h['op'].get('reason', ''), 'time': h['time']})
                elif t == 'state' and h['op'].get('to') == 'x' and tid in accepted:
                    out['completed_after_accept'] += 1
        return out

    # ------------------------------------------------------------ notifications

    def notify(self, key, title, body, url, kind='info', task=None, private_body=None):
        """Record once per key; delivery is attempted separately and may fail or repeat on a device."""
        with self.lock:
            if key in self.notified:
                return None
            row = {'kind': 'notify', 'key': key, 'type': kind, 'title': title, 'body': body, 'url': url, 'task': task,
                   'private': private_body}
            self.append([row])
            return row

    def due_notifications(self, at=None):
        """Reminders and deadline escalations due now. Returns the rows newly recorded."""
        at = at or now()
        today = at.date()
        new = []
        with self.lock:
            self.refresh()
            items = [i for i in self.doc.items if md.is_open(i) and i.section in ('queue', 'inbox')]
            hh, mm = (int(x) for x in self.prefs.get('remind_at', '08:00').split(':'))
            for item in items:
                key = key_of(item)
                text = md.strip_id(item.text)
                on = item.meta.get('on')
                if on and self.prefs.get('reminders', True):
                    when = dt.datetime.combine(dt.date.fromisoformat(on),
                                               dt.time(*map(int, (item.meta.get('at') or f'{hh:02d}:{mm:02d}').split(':'))),
                                               at.tzinfo)
                    # Remind at the time, and catch up within two days if the server was down; never older.
                    if when <= at < when + dt.timedelta(days=2):
                        row = self.notify(f'remind:{item.fp if not item.id else item.id}:{on}{item.meta.get("at", "")}',
                                          headline(text), 'Reminder', f'#/t/{key}', 'reminder', key, text)
                        if row:
                            new.append(row)
                by = item.meta.get('by')
                important = item.meta.get('priority', 1) <= 1 and not item.meta.get('estimated')
                if by and important and self.prefs.get('deadlines', True):
                    due = dt.date.fromisoformat(by)
                    stage = None
                    if due == today + dt.timedelta(days=1) and at.hour >= 18:
                        stage = 'tomorrow'
                    elif due == today and at.hour >= hh:
                        stage = 'today'
                    elif due == today - dt.timedelta(days=1) and at.hour >= hh:
                        stage = 'missed'
                    if stage:
                        label = {'tomorrow': 'Due tomorrow', 'today': 'Due today', 'missed': 'Missed yesterday'}[stage]
                        row = self.notify(f'due:{item.id or item.fp}:{by}:{stage}', headline(text), label,
                                          f'#/t/{key}', 'deadline', key, text)
                        if row:
                            new.append(row)
        return new


# ---------------------------------------------------------------- helpers

LEAD_RE = re.compile(r'^(?:P[0-3]: )?(?:(?:By|On) ' + md.DATE + r'(?:,? (?:at )?' + md.TIME + r')?[.?]\s*|' + md.DATE + r'\.\s*)?', re.I)


def headline(text, limit=110):
    """A task as a notification title: its words first, without the priority and date the body already gives."""
    words = LEAD_RE.sub('', md.strip_id(text)).strip() or md.strip_id(text).strip()
    return words if len(words) <= limit else words[:limit - 1].rstrip() + '…'


def progress(markdown):
    """0 open, 1 started, 2 partly done, 3 done or skipped."""
    m = md.ITEM_RE.match(md.split_lines(markdown)[0]) if markdown else None
    if not m:
        return 0
    return 3 if m[2] == 'x' or md.SKIP_RE.match(m[3]) else {'>': 1, '.': 2}.get(m[2], 0)


def state_word(markdown):
    m = md.ITEM_RE.match(md.split_lines(markdown)[0]) if markdown else None
    if m and md.SKIP_RE.match(m[3]):
        return 'skipped'
    return {'x': 'done', '>': 'started', '.': 'partly done'}.get(m[2] if m else None, 'open')


def action_label(op):
    kind = op.get('type')
    if kind == 'state':
        return {'x': 'Mark done again', '>': 'Mark started again', '.': 'Mark partly done again',
                ' ': 'Reopen it again'}.get(op.get('to'), 'Apply my change again')
    return {'skip': 'Skip it again', 'unskip': 'Unskip it again', 'move': 'Move it again', 'edit': 'Apply my edit again',
            'due': 'Set the date again', 'schedule': 'Set the reminder again', 'deadline': 'Set the deadline again',
            'priority': 'Set the priority again', 'mention': 'Apply the mention again',
            'delete': 'Delete it again'}.get(kind, 'Apply my change again')


def urgency(item, today):
    meta = item.meta
    score = {0: 40, 1: 25, 2: 10, 3: 2}.get(meta.get('priority'), 15)
    if meta.get('by'):
        days = (dt.date.fromisoformat(meta['by']) - today).days
        score += max(0, 30 - 4 * days) * (0.6 if meta.get('estimated') else 1)
    if meta.get('captured'):
        score += max(0, 10 - (today - dt.date.fromisoformat(meta['captured'])).days)
    return round(score, 1)


def fp_of_markdown(markdown):
    if not markdown:
        return None
    m = md.ITEM_RE.match(md.split_lines(markdown)[0])
    return md.fingerprint(m[3]) if m else None


NAME = re.compile(r'[A-Za-z][\w-]{0,30}')


def split_prefix(text):
    """'#SKIP reason. ' + 'P1: ' + leading date phrase + rest. The ID comment is kept aside."""
    idm = md.ID_RE.search(text)
    body = md.ID_RE.sub('', text).strip()
    skip = ''
    if m := md.SKIP_RE.match(body):
        after = body[m.end():]
        lead = re.search(r'(?:^|(?<=\s))(?:P[0-3]: |(?:[^\w\s]{1,3} )?' + md.DATE + r'\.|By |On |@)', after)
        dm = None if lead else re.match(r'^([^.\n]{1,120})\.\s+(?=\S)', after)
        cut = m.end() + (lead.start() if lead else dm.end() if dm else 0)
        skip, body = body[:cut], body[cut:]
    pm = re.match(r'P[0-3]: ', body)
    pri = pm[0] if pm else ''
    body = body[len(pri):]
    return skip, pri, body, (f' <!-- id:{idm[1]} -->' if idm else '')


def set_priority(text, priority):
    skip, _, body, ident = split_prefix(text)
    pri = f'P{int(priority)}: ' if priority is not None and str(priority) in '0123' else ''
    return skip + pri + body + ident


def set_due(text, kind, iso_date, at, estimated, captured):
    """One date per task: a reminder (On), a deadline (By, maybe estimated) or a start date (the plain `DATE.`, which
    defers the task while it is in the future). With no kind, the capture date comes back."""
    if kind not in ('on', 'by', 'start', None, ''):
        raise ValueError('due kind must be on, by, start or empty')
    skip, pri, body, ident = split_prefix(text)
    emoji = ''
    m = re.match(r'(?:([^\w\s]{1,3}) )?(?:(?:On|By) )?' + md.DATE + r'(?:,? (?:at )?' + md.TIME + r')?\??\.?\s*', body, re.I)
    if m and m.end() > 0 and md.parse_date(m[2], m[3], m[4]):
        emoji = (m[1] + ' ') if m[1] else ''
        body = body[m.end():]
    # Any other On/By phrase in the text goes too: one date per task.
    body = re.sub(md.ON_RE.pattern + r'\.?', '', body, count=1, flags=re.I)
    body = re.sub(md.BY_RE.pattern + r'\.?', '', body, count=1)
    body = re.sub(r'\s{2,}', ' ', body).strip()
    if kind and iso_date:
        date = md.fmt_date(dt.date.fromisoformat(iso_date))
        if kind == 'on':
            if at and not re.fullmatch(r'\d{1,2}:\d{2}', at):
                raise ValueError('time must be HH:MM')
            phrase = f'On {date}' + (f' {at}' if at else '') + '. '
        elif kind == 'start':
            phrase = f'{date}. '
        else:
            phrase = f'By {date}' + ('?' if estimated else '.') + ' '
    elif captured:
        phrase = md.fmt_date(dt.date.fromisoformat(captured)) + '. '
    else:
        phrase = ''
    return skip + pri + emoji + phrase + body + ident


def set_mention(text, add=None, remove=None):
    skip, pri, body, ident = split_prefix(text)
    full = pri + body
    for name in [remove] if remove else []:
        if not NAME.fullmatch(name):
            raise ValueError('invalid name')
        full = re.sub(r'\s?(?<![\w/.])@' + re.escape(name) + r'\b', '', full).strip()
    if add:
        if not NAME.fullmatch(add):
            raise ValueError('invalid name')
        if not re.search(r'(?<![\w/.])@' + re.escape(add) + r'\b', full):
            full = insert_after_prefix(full, f'@{add} ')
    return skip + full + ident


def insert_after_prefix(text, phrase):
    """Insert a phrase after any '#SKIP …', 'Pn: ', capture date or On/By phrase at the start of the text."""
    m = re.match(r'^(P[0-3]: )?((?:[^\w\s]{1,3} )?(?:On |By )?' + md.DATE + r'(?:,? (?:at )?' + md.TIME + r')?(?:\?\.?|\.)\s)?', text, re.I)
    at = m.end() if m else 0
    return text[:at] + phrase + text[at:]


def set_phrase(text, regex, iso_date, at, word, estimated=False):
    idm = md.ID_RE.search(text)
    body = md.ID_RE.sub('', text)
    if iso_date:
        date = dt.date.fromisoformat(iso_date)
        phrase = f'{word} {md.fmt_date(date)}' + (f' {at}' if at else '') + ('?' if estimated else '')
        if regex.search(body):
            body = regex.sub(phrase, body, count=1)
        else:
            body = insert_after_prefix(body, phrase + '. ')
    else:
        body = re.sub(regex.pattern + r'\.?\s?', '', body, count=1, flags=regex.flags)
    return body.rstrip() + (f' <!-- id:{idm[1]} -->' if idm else '')


def merge3(base, mine, theirs):
    """Line-level three-way merge of an item's source. None when both sides changed the same lines."""
    b, a, c = base.split('\n'), mine.split('\n'), theirs.split('\n')

    def changes(x, y):
        out = []
        for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, x, y, autojunk=False).get_opcodes():
            if tag != 'equal':
                out.append((i1, i2, y[j1:j2]))
        return out

    ca, cc = changes(b, a), changes(b, c)
    for i1, i2, _ in ca:
        for k1, k2, _ in cc:
            if max(i1, k1) < min(i2, k2) or (i1 == i2 == k1 == k2) or (i1 == k1):
                return None
    merged = list(b)
    for i1, i2, rep in sorted(ca + cc, key=lambda t: -t[0]):
        merged[i1:i2] = rep
    return '\n'.join(merged)


def summarize(old, new):
    """What an external save changed, by task, for the journal and for history."""
    before = {key_of(i): i for i in old.items}
    after = {key_of(i): i for i in new.items}
    added = [k for k in after if k not in before]
    removed = [k for k in before if k not in after]
    changed = [k for k in after if k in before and (after[k].state != before[k].state or after[k].section != before[k].section)]
    return {'added': len(added), 'removed': len(removed), 'changed': len(changed),
            'sample': [md.strip_id(after[k].text)[:80] for k in added[:3]]}
