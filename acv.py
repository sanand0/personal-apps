#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# ///
"""Personal Apps backend (launcher, Chats, Swipe, TODO, Phone). Standard library only; runs on Linux and Windows.

Subcommands:
  index   Build index.json + an ID-named hardlink mirror of conversation Markdown (Graphene, via a timer).
          Tailscale Serve exposes only that mirror directory, never ~/Documents itself.
  serve   Loopback-only HTTP service (Plutonium) behind Tailscale Serve. Serves the PWA, merges the
          upstream (Graphene) index with the local one, proxies conversations (Graphene first, local
          fallback) and stores synced reading state in SQLite.

Machine-specific settings live in ~/.config/ai-chat-viewer/config.json (override with ACV_CONFIG).
"""
import argparse
import datetime as dt
import gzip
import hashlib
import json
import os
import platform
import re
import sqlite3
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from swipe_store import IMAGE_TYPES, JournalError, SwipeStore
import flow_store
import phone_store
import todo_api

BASE = Path(__file__).resolve().parent
APP = BASE / 'app'
SHARED = BASE / 'shared'
INDEX_VERSION = 1
PARSER_VERSION = 2  # bump when entry_for() output changes: invalidates index caches
FIELDS = {'pos', 'read', 'expand', 'details', 'highlights', 'opened', 'mode', 'star'}
ID_RE = re.compile(r'^[A-Za-z0-9-]{8,64}$')
UUID_RE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)
# Role headings. Keep in sync with app/parse.js (tests/parity.mjs checks both agree on real files).
ROLE_RE = re.compile(r'^(#{1,2}) (User|Assistant|ChatGPT|Claude|Gemini|Codex|System|Tool|human|assistant)[ \t]*$')
FENCE_RE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
CLOSE_RE = re.compile(r'^ {0,3}(`{3,}|~{3,})[ \t]*$')
DETAILS_OPEN_RE = re.compile(r'^\s*<details\b', re.I)
DETAILS_CLOSE_RE = re.compile(r'</details>\s*$', re.I)


def log(*args):
    print(dt.datetime.now().isoformat(timespec='seconds'), *args, file=sys.stderr, flush=True)


def load_config(path: str | None = None) -> dict:
    """Read the machine config. Paths may use ~."""
    path = Path(path or os.environ.get('ACV_CONFIG') or Path.home() / '.config' / 'ai-chat-viewer' / 'config.json')
    cfg = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    cfg.setdefault('host', platform.node().split('.')[0].lower())
    cfg.setdefault('docs', '~/Documents')
    cfg.setdefault('sources', ['chatgpt', 'claude'])
    cfg.setdefault('www', '~/.local/share/ai-chat-viewer/www')
    cfg.setdefault('cache', '~/.cache/ai-chat-viewer')
    cfg.setdefault('db', '~/.local/share/ai-chat-viewer/state.sqlite')
    cfg.setdefault('port', 8768)
    cfg.setdefault('users', [])
    cfg.setdefault('origin', '')
    cfg.setdefault('home_origin', '')
    # llama-server (local models) on its own port, so model output can't read the launcher's /~/ files
    cfg.setdefault('ai_origin', cfg['home_origin'] and cfg['home_origin'].rstrip('/') + ':9931')
    cfg.setdefault('swipe', '~/Dropbox/Apps/swipe')
    cfg.setdefault('upstreams', [])
    cfg.setdefault('todo', {})
    cfg.setdefault('phone', {})  # host: SSH name of the phone ('' turns live access off); ssh: client command
    cfg.setdefault('flows', {})  # scripts: folder with `flow` and `phonerecordings`; uv: how to run them
    cfg.setdefault('dev', False)
    cfg.setdefault('chats_data', '~/Dropbox/Apps/chats' if cfg['host'] == 'plutonium' and not cfg['dev'] else None)
    for key in ('docs', 'www', 'cache', 'db', 'swipe'):
        cfg[key] = Path(cfg[key]).expanduser()
    if cfg['chats_data']:
        cfg['chats_data'] = Path(cfg['chats_data']).expanduser()
    return cfg


# ---------------------------------------------------------------- Markdown scanning

def role_lines(text: str) -> list[tuple[int, str]]:
    """Return (line number, role) for each message heading, ignoring fenced code and <details>.

    The heading level (# or ##) is fixed by the first role heading so `# User` inside a `## User` export
    (e.g. a quoted transcript) doesn't split messages.
    """
    out, fence, depth, level = [], None, 0, None
    for no, line in enumerate(text.split('\n')):
        if fence:
            if (m := CLOSE_RE.match(line)) and m[1][0] == fence[0] and len(m[1]) >= len(fence):
                fence = None
            continue
        if m := FENCE_RE.match(line):
            fence = m[1]
            continue
        if DETAILS_OPEN_RE.match(line):
            depth += 1
        if DETAILS_CLOSE_RE.search(line):
            depth = max(0, depth - 1)
        if depth or no == 0 or not (m := ROLE_RE.match(line)):
            continue
        if level is None:
            level = len(m[1])
        if len(m[1]) == level:
            out.append((no, m[2]))
    return out


def parse_time(value: str) -> int | None:
    """Parse ISO or 'Aug 17, 2026, 9:39 AM' (host-local) into epoch ms."""
    value = value.strip().strip('"')
    for parse in (lambda v: dt.datetime.fromisoformat(v.replace('Z', '+00:00')),
                  lambda v: dt.datetime.strptime(v, '%b %d, %Y, %I:%M %p')):
        try:
            return int(parse(value).timestamp() * 1000)
        except ValueError:
            pass
    return None


def read_header(text: str) -> dict:
    """Extract title, link, created, updated, model from either export header style."""
    meta = {}
    if text.startswith('---\n'):
        front, _, _ = text[4:].partition('\n---\n')
        for key, value in re.findall(r'^(title|date|source|created|updated|model): (.+)$', front, re.M):
            value = value.strip()
            if value.startswith('"'):
                try:
                    value = json.loads(value)
                except ValueError:
                    pass
            meta[{'source': 'link', 'date': 'updated'}.get(key, key)] = value.strip()
        return meta
    head = text[:6000]
    if m := re.match(r'# (.*)\n', head):
        meta['title'] = m[1].strip()
    for key, value in re.findall(r'^- (Link|Created|Updated|Model): (.+)$', head.split('\n## ', 1)[0], re.M):
        meta[key.lower()] = value.strip()
    return meta


def entry_for(path: Path, source: str) -> dict:
    """Index entry for one Markdown file. Reads the whole file (callers cache by size + mtime)."""
    text = path.read_bytes().decode('utf-8', errors='replace').replace('\r\n', '\n').removeprefix('﻿')
    meta = read_header(text)
    link = meta.get('link', '')
    uuid = UUID_RE.search(link)
    # Host-independent ID: the provider's conversation UUID; else a hash of source + filename.
    cid = uuid[0].lower() if uuid else 'h-' + hashlib.sha256(f'{source}/{path.name}'.encode()).hexdigest()[:24]
    st = path.stat()
    entry = dict(id=cid, source=source, file=path.name, title=meta.get('title') or path.stem,
                 url=link if link.startswith('https://') else '', mtime=int(st.st_mtime * 1000),
                 size=st.st_size, n=max(1, len(role_lines(text))))
    for key in ('created', 'updated'):
        if meta.get(key) and (when := parse_time(meta[key])):
            entry[key] = when
    if meta.get('model'):
        entry['model'] = meta['model']
    return entry


class Indexer:
    """Incrementally index ~/Documents/<source>/*.md. Re-reads only files whose size/mtime changed."""

    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.cache_path = cfg['cache'] / f'index-cache-{cfg["host"]}.json'
        try:
            saved = json.loads(self.cache_path.read_text(encoding='utf-8'))
            self.cache = saved['files'] if saved.get('v') == PARSER_VERSION else {}
        except (OSError, ValueError, KeyError, AttributeError):
            self.cache = {}
        self.paths: dict[str, Path] = {}

    def scan(self) -> list[dict]:
        entries, cache, paths = {}, {}, {}
        for source in self.cfg['sources']:
            folder = self.cfg['docs'] / source
            if not folder.is_dir():
                continue
            for item in os.scandir(folder):
                if not item.name.endswith('.md') or not item.is_file():
                    continue
                st = item.stat()
                key = f'{source}/{item.name}'
                sig = [st.st_size, st.st_mtime_ns]
                old = self.cache.get(key)
                try:
                    entry = old['entry'] if old and old['sig'] == sig else entry_for(Path(item.path), source)
                except OSError as e:  # vanished or locked mid-scan; pick it up next time
                    log('skip', key, e)
                    continue
                cache[key] = {'sig': sig, 'entry': entry}
                # Several files may claim one conversation (renamed copies). Keep the newest.
                if entry['id'] not in entries or entry['mtime'] > entries[entry['id']]['mtime']:
                    entries[entry['id']] = entry
                    paths[entry['id']] = Path(item.path)
        if cache != self.cache:
            self.cache = cache
            write_atomic(self.cache_path, json.dumps({'v': PARSER_VERSION, 'files': cache}, ensure_ascii=False).encode('utf-8'))
        self.paths = paths
        return sorted(entries.values(), key=lambda e: e['id'])


def write_atomic(path: Path, data: bytes) -> bool:
    """Write only if content differs. Returns True if written."""
    try:
        if path.read_bytes() == data:
            return False
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f'.{os.getpid()}.tmp')
    tmp.write_bytes(data)
    os.replace(tmp, path)
    return True


def index_json(host: str, entries: list[dict]) -> bytes:
    return json.dumps({'version': INDEX_VERSION, 'host': host, 'entries': entries}, ensure_ascii=False,
                      separators=(',', ':')).encode('utf-8')


def build_mirror(cfg: dict, indexer: Indexer) -> dict:
    """Write www/index.json and www/c/<id>.md hardlinks (copies if linking fails). Idempotent."""
    entries = indexer.scan()
    www = cfg['www']
    folder = www / 'c'
    folder.mkdir(parents=True, exist_ok=True)
    linked = removed = 0
    wanted = {f'{e["id"]}.md': indexer.paths[e['id']] for e in entries}
    for name, src in wanted.items():
        dst = folder / name
        try:
            s, d = src.stat(), (dst.stat() if dst.exists() else None)
            if d and (d.st_ino, d.st_dev) == (s.st_ino, s.st_dev):
                continue
            if d and not d.st_ino and (d.st_size, d.st_mtime_ns) == (s.st_size, s.st_mtime_ns):
                continue  # copy fallback already current
            tmp = folder / f'.{name}.tmp'
            tmp.unlink(missing_ok=True)
            try:
                os.link(src, tmp)
            except OSError:
                import shutil
                shutil.copy2(src, tmp)
            os.replace(tmp, dst)
            linked += 1
        except OSError as e:
            log('mirror skip', name, e)
    for item in os.scandir(folder):
        if item.name not in wanted:
            os.unlink(item.path)
            removed += 1
    changed = write_atomic(www / 'index.json', index_json(cfg['host'], entries))
    return {'entries': len(entries), 'linked': linked, 'removed': removed, 'index_changed': changed}


# ---------------------------------------------------------------- Plutonium service

def etag(entry: dict) -> str:
    return f'"{entry["mtime"]}-{entry["size"]}"'


class Upstream:
    """A replica (e.g. Graphene's Tailscale Serve mirror). Marked down for a while after a failure."""

    def __init__(self, name: str, url: str, timeout: float = 2.5, backoff: float = 30):
        self.name, self.url, self.timeout, self.backoff = name, url.rstrip('/'), timeout, backoff
        self.entries: dict[str, dict] = {}
        self.down_until = 0.0
        self.checked = self.ok_at = 0
        self.error = ''
        self.last_modified = None
        self.ctx = ssl.create_default_context()

    @property
    def up(self) -> bool:
        return time.time() >= self.down_until

    def get(self, path: str, headers: dict | None = None):
        req = urllib.request.Request(self.url + path, headers=headers or {})
        return urllib.request.urlopen(req, timeout=self.timeout, context=self.ctx)

    def fail(self, error: Exception):
        self.error = f'{type(error).__name__}: {error}'[:200]
        self.down_until = time.time() + self.backoff

    def refresh(self) -> bool:
        """Fetch index.json if modified. Returns True if entries changed."""
        self.checked = int(time.time() * 1000)
        headers = {'If-Modified-Since': self.last_modified} if self.last_modified and self.entries else {}
        try:
            with self.get('/index.json', headers) as r:
                data = json.loads(r.read())
                self.last_modified = r.headers.get('Last-Modified')
        except urllib.error.HTTPError as e:
            if e.code == 304:
                self.ok_at, self.down_until, self.error = self.checked, 0, ''
                return False
            self.fail(e)
            return False
        except (OSError, ValueError) as e:
            self.fail(e)
            return False
        self.ok_at, self.down_until, self.error = self.checked, 0, ''
        entries = {e['id']: e for e in data.get('entries', []) if ID_RE.match(str(e.get('id', '')))}
        changed = entries != self.entries
        self.entries = entries
        return changed


class ChatsJournal:
    """Canonical Plutonium event history and access log for Chats."""

    FILE = re.compile(r'^events-(\d{4}-\d{2})\.jsonl$')
    EVENT_FIELDS = {'conv', 'field', 'value', 'client_time', 'device', 'seq', 'server_time'}

    def __init__(self, root: Path):
        self.root = root
        self.lock = threading.Lock()
        self.rows: list[dict] = []
        self.file_state: dict[Path, tuple[int, int]] = {}
        self.unterminated: set[Path] = set()

    def path(self, kind: str, when: dt.datetime | None = None) -> Path:
        when = when or dt.datetime.now(dt.timezone.utc)
        return self.root / f'{kind}-{when.astimezone(dt.timezone.utc):%Y-%m}.jsonl'

    @staticmethod
    def signature(path: Path) -> tuple[int, int]:
        stat = path.stat()
        return stat.st_size, stat.st_mtime_ns

    def event_files(self) -> list[Path]:
        return sorted(path for path in self.root.glob('events-*.jsonl') if self.FILE.fullmatch(path.name))

    def conflicts(self) -> bool:
        return any(path.name.lower().startswith(('events-', 'access-'))
                   and 'conflicted copy' in path.name.lower() for path in self.root.iterdir())

    def load(self) -> list[dict]:
        """Read history and quarantine only a malformed unterminated tail of the newest file."""
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.conflicts():
            raise ValueError('Dropbox has a conflicted Chats journal')
        paths = self.event_files()
        rows, state, unterminated = [], {}, set()
        for index, path in enumerate(paths):
            before = self.signature(path)
            raw = path.read_bytes()
            if self.signature(path) != before:
                raise OSError(f'{path.name} changed while reading')
            if raw and not raw.endswith(b'\n'):
                end = raw.rfind(b'\n') + 1
                partial = raw[end:]
                try:
                    json.loads(partial)
                except (UnicodeDecodeError, ValueError):
                    if index != len(paths) - 1:
                        raise ValueError(f'Incomplete Chats history in {path.name}')
                    digest = hashlib.sha256(partial).hexdigest()[:16]
                    quarantine = path.with_suffix(f'.{digest}.partial')
                    if quarantine.exists():
                        if quarantine.read_bytes() != partial:
                            raise OSError(f'{quarantine.name} contains different quarantined data')
                    else:
                        with quarantine.open('xb') as stream:
                            stream.write(partial)
                            stream.flush()
                            os.fsync(stream.fileno())
                    with path.open('r+b') as stream:
                        if self.signature(path) != before:
                            raise OSError(f'{path.name} changed before quarantine')
                        stream.truncate(end)
                        stream.flush()
                        os.fsync(stream.fileno())
                    raw = raw[:end]
                else:
                    unterminated.add(path)
            for number, line in enumerate(raw.splitlines(), 1):
                try:
                    event = json.loads(line)
                    self.validate_event(event)
                except (UnicodeDecodeError, ValueError, TypeError, KeyError) as error:
                    raise ValueError(f'Invalid Chats history in {path.name} line {number}') from error
                rows.append(event)
            state[path] = self.signature(path)
        rows.sort(key=lambda event: event['seq'])
        sequences = [event['seq'] for event in rows]
        if len(sequences) != len(set(sequences)):
            raise ValueError('Duplicate Chats event sequence')
        self.rows, self.file_state, self.unterminated = rows, state, unterminated
        return rows

    def validate_event(self, event: dict) -> None:
        if not isinstance(event, dict) or not self.EVENT_FIELDS <= event.keys():
            raise ValueError('bad event fields')
        if (not ID_RE.fullmatch(str(event['conv'])) or event['field'] not in FIELDS
                or type(event['client_time']) is not int or event['client_time'] <= 0
                or type(event['seq']) is not int or event['seq'] <= 0
                or ('state_time' in event and (type(event['state_time']) is not int or event['state_time'] <= 0))
                or not isinstance(event['device'], str) or not re.fullmatch(r'[A-Za-z0-9-]{4,64}', event['device'])
                or not isinstance(event['server_time'], str)
                or ('browser_device_id' in event and not UUID_RE.fullmatch(str(event['browser_device_id'])))
                or ('device_name' in event and (not isinstance(event['device_name'], str) or len(event['device_name']) > 32))):
            raise ValueError('bad event values')
        parsed = dt.datetime.fromisoformat(event['server_time'].replace('Z', '+00:00'))
        if parsed.utcoffset() is None:
            raise ValueError('server_time must include a timezone')
        json.dumps(event['value'], ensure_ascii=False, separators=(',', ':'))

    def replay(self, store: 'Store') -> None:
        """Restore the latest journaled value for each field when it is newer than SQLite."""
        if not self.rows:
            return
        with store.lock:
            self.replay_locked(store)

    def replay_locked(self, store: 'Store') -> None:
        """Replay while the caller holds the store lock, including after a failed state transaction."""
        store.db.execute('BEGIN IMMEDIATE')
        try:
            for event in self.rows:
                row = store.db.execute('SELECT seq FROM state WHERE conv=? AND field=?',
                                       (event['conv'], event['field'])).fetchone()
                if row and row[0] >= event['seq']:
                    continue
                store.db.execute('INSERT OR REPLACE INTO state VALUES (?,?,?,?,?,?)',
                    (event['conv'], event['field'],
                     json.dumps(event['value'], ensure_ascii=False, separators=(',', ':')),
                     event.get('state_time', event['client_time']), event['device'], event['seq']))
            store.db.execute('COMMIT')
        except Exception:
            store.db.execute('ROLLBACK')
            raise

    def append(self, events: list[dict]) -> None:
        if not events:
            return
        with self.lock:
            for event in events:
                self.validate_event(event)
            path = self.path('events', dt.datetime.fromisoformat(events[0]['server_time'].replace('Z', '+00:00')))
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
            if self.conflicts():
                raise OSError('Dropbox has a conflicted Chats journal')
            previous = self.file_state.get(path)
            exists = path.exists()
            if exists != (previous is not None) or (exists and self.signature(path) != previous):
                raise OSError(f'{path.name} changed before append; retry')
            payload = b''
            if path in self.unterminated:
                payload += b'\n'
            payload += b''.join(
                json.dumps(event, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n'
                for event in events
            )
            flags = os.O_CREAT | os.O_WRONLY | os.O_APPEND
            fd = os.open(path, flags, 0o600)
            with os.fdopen(fd, 'ab') as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            if previous is None and os.name != 'nt':
                fd = os.open(self.root, os.O_RDONLY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            self.file_state[path] = self.signature(path)
            self.unterminated.discard(path)
            self.rows.extend(events)

    def append_access(self, row: dict) -> None:
        """Append one request record. Access logging must never break an HTTP response."""
        when = dt.datetime.fromisoformat(row['time'].replace('Z', '+00:00'))
        path = self.path('access', when)
        try:
            with self.lock:
                self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
                fd = os.open(path, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
                with os.fdopen(fd, 'ab') as stream:
                    stream.write(json.dumps(row, ensure_ascii=False, separators=(',', ':')).encode('utf-8') + b'\n')
                    stream.flush()
        except OSError as error:
            log('Chats access log failed', error)


class Store:
    """Synced reading state. One row per (conversation, field); last user edit wins."""

    def __init__(self, path: Path, journal: ChatsJournal | None = None):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('''CREATE TABLE IF NOT EXISTS state (conv TEXT NOT NULL, field TEXT NOT NULL,
            value TEXT NOT NULL, t INTEGER NOT NULL, device TEXT NOT NULL, seq INTEGER NOT NULL,
            PRIMARY KEY (conv, field))''')
        self.db.execute('CREATE INDEX IF NOT EXISTS state_seq ON state(seq)')
        self.lock = threading.Lock()
        self.journal = journal
        self.journal_error: Exception | None = None
        self.replay_pending = False
        if self.journal:
            try:
                self.journal.load()
                self.journal.replay(self)
            except (OSError, ValueError) as error:
                self.journal_error = error
                log('Chats journal unavailable; preserving SQLite state', error)

    def seq(self) -> int:
        return self.db.execute('SELECT COALESCE(MAX(seq), 0) FROM state').fetchone()[0]

    def put(self, device: str, changes: list[dict], *, browser_device_id: str | None = None,
            device_name: str | None = None) -> dict:
        now = dt.datetime.now(dt.timezone.utc)
        now_ms = int(now.timestamp() * 1000)
        applied = 0
        with self.lock:
            if self.journal_error:
                raise ValueError('Chats journal unavailable') from self.journal_error
            if self.replay_pending and self.journal:
                self.journal.replay_locked(self)
                self.replay_pending = False
            self.db.execute('BEGIN IMMEDIATE')
            try:
                seq = max(self.seq(), self.journal.rows[-1]['seq'] if self.journal and self.journal.rows else 0)
                accepted = []
                pending = {}
                for c in changes:
                    # A device with a fast clock must not win forever: cap edits at server time + 1 min.
                    client_time = int(c['t'])
                    t = min(client_time, now_ms + 60_000)
                    key = (c['c'], c['f'])
                    row = pending.get(key)
                    if row is None:
                        row = self.db.execute('SELECT t, device FROM state WHERE conv=? AND field=?', key).fetchone()
                    if row and (row[0], row[1]) >= (t, device):
                        continue
                    seq += 1
                    event = {'conv': c['c'], 'field': c['f'], 'value': c['v'],
                        'client_time': client_time, 'device': device, 'seq': seq, 'server_time': now.isoformat(),
                        'state_time': t,
                        **({'browser_device_id': browser_device_id} if browser_device_id else {}),
                        **({'device_name': device_name} if device_name else {})}
                    accepted.append(event)
                    pending[key] = (t, device)
                    applied += 1
                if self.journal and accepted:
                    self.journal.append(accepted)
                for event in accepted:
                    self.db.execute('INSERT OR REPLACE INTO state VALUES (?,?,?,?,?,?)',
                        (event['conv'], event['field'],
                         json.dumps(event['value'], ensure_ascii=False, separators=(',', ':')),
                         event['state_time'], event['device'], event['seq']))
                self.db.execute('COMMIT')
            except Exception:
                self.db.execute('ROLLBACK')
                if self.journal and accepted:
                    self.replay_pending = True
                    try:
                        self.journal.replay_locked(self)
                        self.replay_pending = False
                    except sqlite3.Error as error:
                        log('Chats SQLite replay deferred', error)
                raise
        return {'applied': applied, 'seq': seq}

    def since(self, seq: int, limit: int = 5000) -> dict:
        if self.replay_pending and self.journal:
            with self.lock:
                if self.replay_pending:
                    self.journal.replay_locked(self)
                    self.replay_pending = False
        if seq > self.seq():  # server store was reset: resend everything
            seq = 0
        rows = self.db.execute('SELECT conv, field, value, t, device, seq FROM state WHERE seq > ? ORDER BY seq LIMIT ?',
                               (seq, limit)).fetchall()
        return {'seq': rows[-1][5] if rows else seq,
                'more': len(rows) == limit,
                'rows': [{'c': r[0], 'f': r[1], 'v': json.loads(r[2]), 't': r[3], 'd': r[4]} for r in rows]}


def validate_changes(body: dict) -> tuple[str, list[dict]]:
    device = body.get('device')
    changes = body.get('changes')
    if not (isinstance(device, str) and re.fullmatch(r'[A-Za-z0-9-]{4,64}', device)):
        raise ValueError('bad device')
    if not isinstance(changes, list) or len(changes) > 1000:
        raise ValueError('bad changes')
    for c in changes:
        if not (isinstance(c, dict) and ID_RE.match(str(c.get('c', ''))) and c.get('f') in FIELDS
                and isinstance(c.get('t'), int) and c['t'] > 0 and 'v' in c):
            raise ValueError('bad change')
        if len(json.dumps(c['v'])) > 256 * 1024:
            raise ValueError('value too large')
    return device, changes


class DeviceStore:
    """Keep the shared browser identity and its explicitly chosen display name."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('''CREATE TABLE IF NOT EXISTS devices (
            id TEXT PRIMARY KEY, name TEXT, user_agent TEXT NOT NULL,
            first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL)''')
        self.lock = threading.Lock()

    @staticmethod
    def valid_id(device_id: str) -> bool:
        return isinstance(device_id, str) and UUID_RE.fullmatch(device_id) is not None

    @staticmethod
    def valid_name(name: str) -> str:
        if not isinstance(name, str):
            raise ValueError('bad device name')
        name = name.strip()
        if not 1 <= len(name) <= 32 or any(ord(char) < 32 or ord(char) == 127 for char in name):
            raise ValueError('device name must be 1–32 characters')
        return name

    def get(self, device_id: str) -> dict | None:
        with self.lock:
            row = self.db.execute(
                'SELECT id, name, user_agent, first_seen, last_seen FROM devices WHERE id=?',
                (device_id,),
            ).fetchone()
        return dict(zip(('device_id', 'name', 'user_agent', 'first_seen', 'last_seen'), row)) if row else None

    def seen(self, device_id: str, name: str | None, user_agent: str, now: int) -> dict:
        """Update activity metadata; sync-provided names never rename a registered device."""
        if not self.valid_id(device_id):
            raise ValueError('bad browser device id')
        user_agent = user_agent[:1024] if isinstance(user_agent, str) else ''
        with self.lock:
            self.db.execute('''INSERT INTO devices (id, name, user_agent, first_seen, last_seen)
                VALUES (?, NULL, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    user_agent=CASE WHEN excluded.user_agent='' THEN devices.user_agent ELSE excluded.user_agent END,
                    last_seen=MAX(devices.last_seen, excluded.last_seen)''',
                (device_id, user_agent, now, now))
            row = self.db.execute(
                'SELECT id, name, user_agent, first_seen, last_seen FROM devices WHERE id=?',
                (device_id,),
            ).fetchone()
        return dict(zip(('device_id', 'name', 'user_agent', 'first_seen', 'last_seen'), row))

    def set_name(self, device_id: str, name: str, user_agent: str, now: int) -> dict:
        """Set a name only when the browser explicitly submits the rename form."""
        if not self.valid_id(device_id):
            raise ValueError('bad browser device id')
        name = self.valid_name(name)
        user_agent = user_agent[:1024] if isinstance(user_agent, str) else ''
        with self.lock:
            self.db.execute('''INSERT INTO devices (id, name, user_agent, first_seen, last_seen)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name=excluded.name,
                    user_agent=CASE WHEN excluded.user_agent='' THEN devices.user_agent ELSE excluded.user_agent END,
                    last_seen=MAX(devices.last_seen, excluded.last_seen)''',
                (device_id, name, user_agent, now, now))
            row = self.db.execute(
                'SELECT id, name, user_agent, first_seen, last_seen FROM devices WHERE id=?',
                (device_id,),
            ).fetchone()
        return dict(zip(('device_id', 'name', 'user_agent', 'first_seen', 'last_seen'), row))


class Service:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.indexer = Indexer(cfg)
        self.local: dict[str, dict] = {}
        self.local_ok = 0
        self.upstreams = [Upstream(u['name'], u['url']) for u in cfg['upstreams']]
        self.chats_journal = (ChatsJournal(cfg['chats_data'])
                              if cfg.get('host') == 'plutonium' and cfg.get('chats_data') else None)
        self.store = Store(cfg['db'], self.chats_journal)
        self.devices = DeviceStore(cfg['db'])
        self.lock = threading.Lock()
        self.refresh_lock = threading.Lock()
        self.upstream_at = self.local_at = 0.0
        self.scanning = False
        self.merged: list[dict] = []
        self.by_id: dict[str, dict] = {}
        self.index_body = b''
        self.index_gzip = b''
        self.index_etag = ''
        self.swipe = SwipeStore(cfg['swipe'], cfg['cache'] / 'swipe-deck.json')
        self.todo = todo_api.TodoService(cfg, self.swipe) if cfg['todo'].get('enabled', True) else None
        self.phone = phone_store.PhoneStore(cfg)
        self.flows = flow_store.FlowStore(cfg, flow_store.notifier(self.todo))
        self.load_app()

    def load_app(self):
        """Read app files once (a deploy restarts the service; dev mode reloads per request). The service
        worker is stamped with a content hash so every deploy installs a fresh offline shell."""
        def read(directory):
            return {p.relative_to(directory).as_posix(): p.read_bytes() for p in sorted(directory.rglob('*')) if p.is_file()}

        def stamped(files):
            # Each app's offline shell also caches shared/, so shared changes reinstall every app's shell.
            version = hashlib.sha256(b''.join(k.encode() + v for k, v in (files | shared).items())).hexdigest()[:12]
            return files | {'sw.js': files['sw.js'].replace(b'__VERSION__', version.encode())}

        self.shared_files = shared = read(SHARED)
        self.app_files = stamped(read(APP))
        self.swipe_files = stamped(read(BASE / 'swipe'))
        self.phone_files = read(BASE / 'phone')  # no service worker: it is only useful online
        self.flow_files = read(BASE / 'flows')  # likewise
        web = ('.html', '.js', '.css', '.svg', '.png', '.webmanifest')
        self.todo_files = stamped({k: v for k, v in read(BASE / 'todo').items() if k.endswith(web) and '/' not in k})

    def refresh_local(self) -> bool:
        entries = {e['id']: e for e in self.indexer.scan()}
        self.local_ok = int(time.time() * 1000)
        changed = entries != self.local
        self.local = entries
        return changed

    def merge(self):
        """Union of all replicas. Each entry carries the host holding its newest copy (upstreams win ties)."""
        merged = {}
        for name, entries in [(u.name, u.entries) for u in self.upstreams] + [(self.cfg['host'], self.local)]:
            for cid, e in entries.items():
                if cid not in merged or e['mtime'] > merged[cid]['mtime']:
                    merged[cid] = dict(e, host=name)
        body = json.dumps(sorted(merged.values(), key=lambda e: e['id']), ensure_ascii=False,
                          separators=(',', ':')).encode('utf-8')
        log('index merged', len(merged), {u.name: len(u.entries) for u in self.upstreams}, self.cfg['host'], len(self.local))
        with self.lock:
            self.by_id = merged
            self.merged = list(merged.values())
            self.index_body = body
            self.index_gzip = gzip.compress(body, 6)
            self.index_etag = '"' + hashlib.sha256(body).hexdigest()[:24] + '"'

    UPSTREAM_TTL = 15  # s: re-check upstream index.json (a cheap 304 when unchanged)
    LOCAL_TTL = 300  # s: re-stat local files, the fallback copy (synced from Graphene hourly anyway)
    LOCAL_TTL_DEGRADED = 30  # s: when an upstream is down, local files are what readers get

    def refresh(self):
        """On-demand refresh, called by index/health requests: no work at all while nobody is reading.

        Upstream checks block briefly (a 304 on the LAN); the slower local scan runs in the background.
        Concurrent callers don't wait: they get the current merge.
        """
        if not self.refresh_lock.acquire(blocking=False):
            return
        try:
            now = time.time()
            changed = False
            if now - self.upstream_at >= self.UPSTREAM_TTL:
                self.upstream_at = now
                for u in self.upstreams:
                    if u.up:  # a down upstream is retried once its backoff expires
                        changed |= u.refresh()
            degraded = any(not (u.up and u.ok_at) for u in self.upstreams)
            if not self.scanning and now - self.local_at >= (self.LOCAL_TTL_DEGRADED if degraded else self.LOCAL_TTL):
                self.scanning = True
                self.local_at = now
                threading.Thread(target=self.scan_local, daemon=True).start()
            if changed or not self.index_body:
                self.merge()
        finally:
            self.refresh_lock.release()

    def scan_local(self):
        try:
            if self.refresh_local() or not self.index_body:
                self.merge()
        except OSError as e:
            log('local index failed', e)
        finally:
            self.scanning = False

    def hosts(self) -> list[dict]:
        out = [{'name': u.name, 'ok': u.up and bool(u.ok_at), 'checked': u.checked, 'okAt': u.ok_at,
                'count': len(u.entries), 'error': u.error} for u in self.upstreams]
        return out + [{'name': self.cfg['host'], 'ok': True, 'checked': self.local_ok, 'okAt': self.local_ok,
                       'count': len(self.local), 'error': ''}]

    def content(self, cid: str) -> tuple[bytes, dict] | None:
        """Newest available copy: upstream first (if it has the newest version), else local."""
        best = self.by_id.get(cid)
        local = self.local.get(cid)
        for u in self.upstreams:
            ue = u.entries.get(cid)
            if not ue or not u.up or (local and local['mtime'] > ue['mtime']):
                continue
            try:
                with u.get(f'/c/{cid}.md') as r:
                    return r.read(), ue | {'host': u.name}
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    u.fail(e)
            except OSError as e:
                u.fail(e)
                log('upstream failed', u.name, e)
        path = self.indexer.paths.get(cid)
        if not local or not path:
            return None
        try:
            return path.read_bytes(), local | {'host': self.cfg['host'], 'stale': bool(best and best['mtime'] > local['mtime'])}
        except OSError:
            return None


def make_handler(svc: Service):
    cfg = svc.cfg
    users = {u.lower() for u in cfg['users']}
    origin = cfg['origin'].rstrip('/')
    home_host = urlsplit(cfg['home_origin']).netloc
    allowed_hosts = {urlsplit(url).netloc for url in (origin, cfg['home_origin']) if url}
    local_hosts = {f'{host}:{cfg["port"]}' for host in ('127.0.0.1', 'localhost', '[::1]')}
    app_paths = {'chats': origin, 'swipe': origin, 'todo': origin, 'phone': origin, 'flows': origin}
    # Launcher files on the port-443 origin: its own, plus the shared palette and fonts (nothing else from shared/).
    home_files = {'/': BASE / 'home' / 'index.html', '/home.css': BASE / 'home' / 'style.css',
                  '/home.js': BASE / 'home' / 'app.js', '/icons.svg': BASE / 'home' / 'icons.svg',
                  '/view': BASE / 'home' / 'view.html', '/view.js': BASE / 'home' / 'view.js', '/view.css': BASE / 'home' / 'view.css',
                  '/shared/theme.css': SHARED / 'theme.css', '/shared/theme.js': SHARED / 'theme.js',
                  '/shared/device.js': SHARED / 'device.js',
                  **{f'/shared/fonts/{p.name}': p for p in (SHARED / 'fonts').glob('*.woff2')}}
    app_csp = ("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; "
               "connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; "
               "frame-ancestors 'none'; object-src 'none'")
    types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
             '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
             **IMAGE_TYPES, '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json'}

    class Handler(BaseHTTPRequestHandler):
        server_version = 'acv'
        sys_version = ''
        protocol_version = 'HTTP/1.1'

        def handle_one_request(self):
            self._request_started = time.perf_counter()
            self._response_status = 0
            self._response_stale = None
            self._serving_host = cfg['host']
            self._access_written = False
            try:
                super().handle_one_request()
            except (ConnectionError, TimeoutError):
                raise

        def end_headers(self):
            self.log_access()
            super().end_headers()

        def log_access(self):
            path = urlsplit(getattr(self, 'path', '')).path
            if (self._access_written or not self._response_status or
                    not (path.startswith('/chats/api/') or path == '/api/device') or not svc.chats_journal):
                return
            self._access_written = True
            try:
                cookie = SimpleCookie(self.headers.get('Cookie', ''))
                browser = cookie.get('personal-apps-device')
                device_id = browser.value if browser else None
                device = svc.devices.get(device_id) if device_id and svc.devices.valid_id(device_id) else None
                match = re.match(r'^/chats/api/c/([^/]+)$', path)
                row = {'time': dt.datetime.now(dt.timezone.utc).isoformat(), 'route': path,
                       'chat_id': match[1] if match else None, 'status': self._response_status,
                       'ms': round((time.perf_counter() - self._request_started) * 1000, 1),
                       'device': device_id if device else None,
                       'device_name': device['name'] if device else None,
                       'serving_host': self._serving_host, 'stale': self._response_stale}
                svc.chats_journal.append_access(row)
            except Exception as error:
                log('Chats access log failed', error)

        def send_response(self, code, message=None):
            self._response_status = code
            super().send_response(code, message)

        def send_header(self, keyword, value):
            if keyword.lower() == 'x-chat-stale':
                self._response_stale = value == '1'
            elif keyword.lower() == 'x-chat-host':
                self._serving_host = value
            super().send_header(keyword, value)

        def log_message(self, fmt, *args):
            if cfg.get('verbose'):
                log(self.address_string(), fmt % args)

        def send(self, code: int, body: bytes = b'', ctype: str = 'application/json', headers: dict | None = None,
                 compressible: bool = True):
            headers = dict(headers or {})
            if compressible and len(body) > 1024 and 'gzip' in self.headers.get('Accept-Encoding', ''):
                body = gzip.compress(body, 5)
                headers['Content-Encoding'] = 'gzip'
            self.send_response(code)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
            self.send_header('Vary', 'Accept-Encoding')
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def json(self, data, code=200, headers=None):
            self.send(code, json.dumps(data, ensure_ascii=False, separators=(',', ':')).encode('utf-8'),
                      headers={'Cache-Control': 'no-store', **(headers or {})})

        def deny(self, code: int, msg: str):
            self.json({'error': msg}, code)

        def authorized(self) -> bool:
            # Tailscale Serve sets Tailscale-User-Login (and strips client-supplied copies) for tailnet users.
            host = self.headers.get('Host', '')
            if cfg['dev'] and self.client_address[0] in ('127.0.0.1', '::1') and host in local_hosts:
                return True
            if host not in allowed_hosts:  # DNS-rebinding guard for the loopback port
                return False
            return self.headers.get('Tailscale-User-Login', '').strip().lower() in users

        def same_origin(self) -> bool:
            host = self.headers.get('Host', '')
            expected = f'http://{host}' if cfg['dev'] and host in local_hosts else origin
            return (self.headers.get('Origin', '').rstrip('/') == expected
                    and self.headers.get('Sec-Fetch-Site', 'same-origin') == 'same-origin')

        def device_origin(self) -> bool:
            host = self.headers.get('Host', '')
            expected = f'http://{host}' if cfg['dev'] and host in local_hosts else (
                cfg['home_origin'].rstrip('/') if host == home_host else origin)
            supplied = self.headers.get('Origin')
            fetch_site = self.headers.get('Sec-Fetch-Site', 'none')
            return (not supplied or supplied.rstrip('/') == expected) and fetch_site in ('same-origin', 'none')

        def device_cookie(self):
            cookies = SimpleCookie(self.headers.get('Cookie', ''))
            item = cookies.get('personal-apps-device')
            value = item.value if item else ''
            if not svc.devices.valid_id(value):
                value = str(uuid.uuid4())
            return value, not item or item.value != value

        def sync_device(self):
            cookie = SimpleCookie(self.headers.get('Cookie', '')).get('personal-apps-device')
            if not cookie or not svc.devices.valid_id(cookie.value):
                return {}
            try:
                device = svc.devices.seen(cookie.value, None, self.headers.get('User-Agent', ''), int(time.time()))
            except (OSError, sqlite3.Error) as error:
                log('Device metadata unavailable', error)
                return {}
            return {'browser_device_id': cookie.value, 'device_name': device['name']}

        def device_api(self, method):
            if not self.device_origin():
                return self.deny(403, 'cross-origin')
            if method == 'POST' and not self.headers.get('Origin'):
                return self.deny(403, 'cross-origin')
            device_id, new_cookie = self.device_cookie()
            now = int(time.time())
            user_agent = self.headers.get('User-Agent', '')
            try:
                if method == 'GET':
                    data = svc.devices.seen(device_id, None, user_agent, now)
                else:
                    if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                        return self.deny(415, 'json only')
                    size = int(self.headers.get('Content-Length') or 0)
                    if not 0 < size <= 4096 or self.headers.get('Transfer-Encoding'):
                        return self.deny(413, 'invalid body size')
                    raw = self.rfile.read(size)
                    if len(raw) != size:
                        return self.deny(400, 'incomplete request body')
                    body = json.loads(raw)
                    if not isinstance(body, dict) or set(body) != {'name'}:
                        return self.deny(400, 'expected device name')
                    data = svc.devices.set_name(device_id, body['name'], user_agent, now)
            except (ValueError, TypeError, json.JSONDecodeError) as error:
                return self.deny(400, str(error))
            except (OSError, sqlite3.Error):
                return self.deny(503, 'device storage unavailable')
            headers = {}
            if new_cookie:
                secure = '; Secure' if not cfg['dev'] else ''
                headers['Set-Cookie'] = (f'personal-apps-device={device_id}; Path=/; Max-Age=315360000; '
                                         f'HttpOnly; SameSite=Lax{secure}')
            return self.json(data, headers=headers)

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            if not self.authorized():
                return self.deny(403, 'forbidden')
            url = urlsplit(self.path)
            path, query = url.path, parse_qs(url.query)
            if path == '/api/device':
                return self.device_api('GET')
            if self.headers.get('Host') == home_host:
                return self.home(url)
            if path.startswith('/todo/api/agent/') and svc.todo:
                return todo_api.route(self, svc.todo, 'GET', path, query) or self.deny(404, 'not found')
            if path.startswith(('/chats/api/', '/swipe/api/', '/todo/api/', '/phone/api/', '/flows/api/')):
                fetch_site = self.headers.get('Sec-Fetch-Site', 'none')
                if (fetch_site not in ('same-origin', 'none') or
                        (self.headers.get('Origin') and not self.same_origin())):
                    return self.deny(403, 'cross-origin')
            if path.startswith('/swipe/api/'):
                return self.swipe_api(path, query)
            if path.startswith('/phone/api/'):
                return phone_store.route(self, svc.phone, path, query)
            if path.startswith('/flows/api/'):
                return flow_store.route(self, svc.flows, 'GET', path, query)
            if path.startswith('/todo/api/'):
                if not svc.todo:
                    return self.deny(404, 'not found')
                return todo_api.route(self, svc.todo, 'GET', path, query) or self.deny(404, 'not found')
            if path in ('/chats/api/index', '/chats/api/health'):
                svc.refresh()
            if path == '/chats/api/index':
                return self.index(query)
            if path.startswith('/chats/api/c/'):
                return self.conversation(path.removeprefix('/chats/api/c/'))
            if path == '/chats/api/state':
                try:
                    since = int(query.get('since', ['0'])[0])
                except ValueError:
                    return self.deny(400, 'bad since')
                return self.json(svc.store.since(since))
            if path == '/chats/api/health':
                return self.json({'hosts': svc.hosts(), 'entries': len(svc.merged)})
            return self.static(path)

        def redirect(self, target, url, code=302):
            if url.query:
                target += '?' + url.query
            self.send(code, headers={'Location': target, 'Cache-Control': 'no-store'})

        def home(self, url):
            path = url.path
            group = path.split('/')[1] if path.startswith('/') else ''
            if group in ('chats', 'swipe', 'todo', 'phone', 'flows') and (path == f'/{group}/api' or path.startswith(f'/{group}/api/')):
                return self.deny(404, 'not found')
            if path in ('/ai', '/ai/') and cfg['ai_origin']:
                return self.redirect(cfg['ai_origin'] + '/', url)
            if app_paths.get(group):
                target = path if path != f'/{group}' else path + '/'
                return self.redirect(app_paths[group] + target, url)
            if file := home_files.get(path):
                return self.asset(file.name, file.read_bytes())  # read per request: edits apply without a restart
            return self.deny(404, 'not found')

        def asset(self, name, body):
            ext = Path(name).suffix.lower()
            headers = {'Content-Security-Policy': app_csp, 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-cache'}
            self.send(200, body, types.get(ext, 'application/octet-stream'), headers,
                      compressible=ext not in ('.woff2', *IMAGE_TYPES))

        def static(self, path: str):
            url = urlsplit(self.path)
            if path in ('/', ''):
                # The launcher, when configured; dev servers have none, so they open Chats.
                return self.redirect(cfg['home_origin'].rstrip('/') + '/' if cfg['home_origin'] else '/chats/', url)
            if path in ('/chats', '/swipe', '/todo', '/phone', '/flows'):
                return self.redirect(path + '/', url)
            if cfg['dev']:
                svc.load_app()
            _, group, rel = path.split('/', 2) if path.count('/') >= 2 else ('', '', '')
            files = {'chats': svc.app_files, 'swipe': svc.swipe_files, 'todo': svc.todo_files, 'phone': svc.phone_files, 'flows': svc.flow_files,
                     'shared': svc.shared_files}.get(group, {})
            rel = rel or 'index.html'
            body = files.get(rel)
            if body is None:
                return self.deny(404, 'not found')
            self.asset(rel, body)

        def swipe_api(self, path, query, batch=()):
            try:
                if path == '/swipe/api/deck':
                    deck = svc.swipe.deck()
                    tag = '"' + hashlib.sha256(json.dumps(deck).encode()).hexdigest()[:24] + '"'
                    if self.headers.get('If-None-Match') == tag:
                        return self.send(304, headers={'ETag': tag, 'Cache-Control': 'no-store'})
                    return self.json(deck, headers={'ETag': tag})
                if path == '/swipe/api/events':
                    device = self.sync_device() if batch else {}
                    return self.json(svc.swipe.sync(int(query.get('since', ['0'])[0]), batch,
                                                    query.get('head', [None])[0], **device))
                if path.startswith('/swipe/api/media/'):
                    revision, _, name = path.removeprefix('/swipe/api/media/').partition('/')
                    body, kind = svc.swipe.media(unquote(name), revision)
                    return self.send(200, body, kind, {'Content-Security-Policy': "sandbox; default-src 'none'",
                                                      'Cache-Control': 'private, max-age=31536000, immutable'},
                                     compressible=False)
            except JournalError as error:
                return self.deny(503, str(error))
            except (ValueError, TypeError) as error:
                return self.deny(400, str(error))
            except OSError:
                return self.deny(503, 'Swipe storage unavailable')
            return self.deny(404, 'not found')

        def index(self, query: dict):
            if not svc.index_body:
                return self.deny(503, 'index not ready')
            meta = {'hosts': svc.hosts(), 'count': len(svc.merged), 'etag': svc.index_etag}
            since = query.get('since', [''])[0]
            if since:
                try:
                    cut = int(since)
                except ValueError:
                    return self.deny(400, 'bad since')
                changed = [e for e in svc.merged if e['mtime'] > cut]
                return self.json(meta | {'delta': True, 'entries': changed})
            if self.headers.get('If-None-Match') == svc.index_etag:
                return self.send(304, b'', headers={'ETag': svc.index_etag})
            # Splice pre-serialized entries to avoid re-encoding ~1 MB on every request.
            head = json.dumps(meta | {'delta': False}, separators=(',', ':'))[:-1].encode()
            body = head + b',"entries":' + svc.index_body + b'}'
            self.send(200, body, headers={'ETag': svc.index_etag, 'Cache-Control': 'no-cache'})

        def conversation(self, cid: str):
            if not ID_RE.match(cid):
                return self.deny(400, 'bad id')
            entry = svc.by_id.get(cid)
            if entry and self.headers.get('If-None-Match') == etag(entry):
                return self.send(304, b'', headers={'ETag': etag(entry), 'X-Chat-Host': entry['host'],
                                                    'X-Chat-Stale': '0'})
            found = svc.content(cid)
            if not found:
                return self.deny(404 if not entry else 502, 'unavailable')
            body, e = found
            headers = {'ETag': etag(e), 'X-Chat-Host': e['host'], 'X-Chat-Mtime': str(e['mtime']),
                       'X-Chat-Stale': '1' if e.get('stale') else '0', 'Cache-Control': 'no-cache',
                       # Inert data: never rendered as a document, even if opened directly.
                       'Content-Security-Policy': "sandbox; default-src 'none'"}
            self.send(200, body, 'text/plain; charset=utf-8', headers)

        def do_POST(self):
            # Early rejections leave the request body unread; don't reuse this keep-alive connection.
            self.close_connection = True
            if not self.authorized():
                return self.deny(403, 'forbidden')
            url = urlsplit(self.path)
            path = url.path
            if path == '/api/device':
                return self.device_api('POST')
            if path.startswith('/todo/api/') and svc.todo and self.headers.get('Host') != home_host:
                return todo_api.route(self, svc.todo, 'POST', path, parse_qs(url.query)) or self.deny(404, 'not found')
            if path.startswith('/flows/api/') and self.headers.get('Host') != home_host:
                try:
                    body = todo_api.body_json(self)
                except ValueError as error:
                    return self.deny(400, str(error))
                if not path.startswith('/flows/api/agent/') and not self.same_origin():
                    return self.deny(403, 'cross-origin')
                return flow_store.route(self, svc.flows, 'POST', path, parse_qs(url.query), body)
            if self.headers.get('Host') == home_host or path not in ('/chats/api/state', '/swipe/api/events'):
                return self.deny(404, 'not found')
            if not self.same_origin():
                return self.deny(403, 'cross-origin')
            if self.headers.get('Content-Type', '').split(';')[0].strip() != 'application/json':
                return self.deny(415, 'json only')
            try:
                size = int(self.headers.get('Content-Length') or 0)
            except ValueError:
                return self.deny(400, 'invalid content length')
            if not 0 < size <= 4 * 1024 * 1024 or self.headers.get('Transfer-Encoding'):
                return self.deny(413, 'invalid body size')
            self.connection.settimeout(15)
            try:
                raw = self.rfile.read(size)
                if len(raw) != size:
                    return self.deny(400, 'incomplete request body')
                body = json.loads(raw)
                if path == '/swipe/api/events':
                    batch = body.get('events') if isinstance(body, dict) else None
                    if not isinstance(batch, list) or len(batch) > 25:
                        return self.deny(400, 'expected up to 25 events')
                    return self.swipe_api(path, parse_qs(url.query), batch)
                device, changes = validate_changes(body)
            except (ValueError, TypeError, AttributeError) as error:
                return self.deny(400, str(error))
            try:
                self.json(svc.store.put(device, changes, **self.sync_device()))
            except (OSError, ValueError) as error:
                log('Chats journal unavailable', error)
                self.deny(503, 'Chats storage unavailable')

    return Handler


class QuietServer(ThreadingHTTPServer):
    """Clients (phones) drop connections all the time; don't log those as errors."""
    # Tailscale passes on a page of thumbnails all at once. Past this many waiting (5 by default), Windows refuses them: a 502.
    request_queue_size = 256
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            super().handle_error(request, client_address)


def serve(cfg: dict):
    if not cfg['users'] and not cfg['dev']:
        sys.exit('config.users is empty: refusing to start (would reject every request)')
    svc = Service(cfg)
    # Listen first: the very first local scan reads every file (~1 min on Windows). Until the first merge,
    # /api/index answers 503 and the app keeps showing its cached index. After that, nothing runs until asked.
    server = QuietServer(('127.0.0.1', cfg['port']), make_handler(svc))
    threading.Thread(target=svc.refresh, daemon=True).start()
    if svc.todo:
        svc.todo.start()
    log(f'serving http://127.0.0.1:{cfg["port"]} upstreams={[u.url for u in svc.upstreams]}')
    server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('command', choices=['index', 'serve'])
    parser.add_argument('--config', help='config.json path (default ~/.config/ai-chat-viewer/config.json)')
    parser.add_argument('--settle', action='store_true',
                        help='index: re-scan every 3 s until nothing changes, so a backup that is still writing '
                             'is fully indexed by the run its first write triggered (systemd path units drop '
                             'events that arrive while the service is running)')
    args = parser.parse_args()
    cfg = load_config(args.config)
    if args.command == 'index':
        indexer = Indexer(cfg)
        for _ in range(100):  # bounded: ~5 min of continuous writes
            t = time.time()
            stats = build_mirror(cfg, indexer)
            log('index', json.dumps(stats), f'{time.time() - t:.2f}s')
            if not args.settle or not (stats['linked'] or stats['removed'] or stats['index_changed']):
                break
            time.sleep(3)
    else:
        serve(cfg)


if __name__ == '__main__':
    main()
