"""Swipe's editable deck and append-only, server-ordered decision journal."""
import datetime as dt
import hashlib
import json
import os
import posixpath
import re
import threading
import urllib.parse
from pathlib import Path

TOKEN = re.compile(r'[A-Za-z0-9_-]{1,80}')
REV = re.compile(r'[0-9a-f]{24}')
MONTH = re.compile(r'decisions-([0-9]{4}-(?:0[1-9]|1[0-2]))\.jsonl')
IMAGE_TYPES = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
               '.webp': 'image/webp', '.gif': 'image/gif', '.avif': 'image/avif'}
PAGE_SIZE = 250
MAX_MEDIA = 12 * 1024 * 1024
LINK = re.compile(r'\]\(\s*(?:<([^>\n]+)>|([^)\s]+))')


class JournalError(Exception):
    """Canonical history needs repair before another write can be accepted."""


def encoded(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def digest(data):
    return hashlib.sha256(data).hexdigest()[:24]


def signature(stat):
    return stat.st_ino, stat.st_ctime_ns, stat.st_mtime_ns, stat.st_size


def token(value):
    return isinstance(value, str) and TOKEN.fullmatch(value)


def string(value, limit, required=False):
    if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
        raise ValueError('invalid text field')
    value.encode('utf-8')
    return value


def strings(value, count, limit):
    if not isinstance(value, list) or len(value) > count:
        raise ValueError('invalid list field')
    return [string(item, limit, True) for item in value]


def card_fields(row):
    """The revision covers the decision and the context used to make it."""
    if not isinstance(row, dict) or not token(row.get('id')):
        raise ValueError('invalid card ID')
    card = {'id': row['id']}
    for key, limit in [('question', 1000), ('a', 4000), ('b', 4000)]:
        card[key] = string(row.get(key), limit, True)
    for key, limit in [('category', 80), ('context', 12000), ('reveal', 12000)]:
        if key in row:
            card[key] = string(row[key], limit)
    for key, count, limit in [('tags', 12, 80), ('sources', 12, 2000)]:
        if key in row:
            card[key] = strings(row[key], count, limit)
    if 'media' in row:
        names = strings(row['media'], 12, 150)
        if any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_. -]*', name)
               or Path(name).suffix.lower() not in IMAGE_TYPES for name in names):
            raise ValueError('invalid media filename')
        card['media'] = names
    if 'prediction' in row:
        card['prediction'] = prediction(row['prediction'])
    return card


def prediction(value):
    """An agent's guess at my first vote: {option: a|b|equal, confidence: (0, 1], reason}.

    Swipe hides it until I vote. It stays out of card_revision on purpose: adding or revising a guess must
    not change any card's rev, which would break replay of journals written before predictions existed.
    Each vote's snapshot keeps the guess that was showing, so the journal alone can score it later.
    """
    if (not isinstance(value, dict) or set(value) != {'option', 'confidence', 'reason'}
            or value['option'] not in ('a', 'b', 'equal')
            or type(value['confidence']) not in (int, float) or not 0 < value['confidence'] <= 1):
        raise ValueError('invalid prediction')
    return {'option': value['option'], 'confidence': value['confidence'], 'reason': string(value['reason'], 1000, True)}


def card_revision(card, media):
    fields = [card.get(key) for key in ('question', 'a', 'b', 'context', 'reveal', 'sources')]
    return digest(encoded([*fields, media]))


def home_path(href):
    """A deck link into the launcher's home mount (`~/x`, `/~/x`), as the decoded path the browser asks for."""
    path = urllib.parse.unquote(re.split(r'[?#]', href, maxsplit=1)[0].strip())
    path = posixpath.normpath('/' + path if path.startswith('~/') else path)
    return path if path.startswith('/~/') else None


def missing_links(card, home):
    """Links to files that are not in Plutonium's home, e.g. ones that exist only on Graphene."""
    text = card.get('context', '') + '\n' + card.get('reveal', '')
    hrefs = [*card.get('sources', []), *(quoted or bare for quoted, bare in LINK.findall(text))]
    missing = []
    for path in filter(None, map(home_path, hrefs)):
        if path not in missing and not (home / path[3:]).exists():
            missing.append(path)
    return missing


def parse_deck(raw):
    """Parse a complete JSONL snapshot, reporting the offending line without its content."""
    if raw and not raw.endswith(b'\n'):
        raise ValueError('pending.jsonl has an incomplete final line')
    cards = {}
    for number, line in enumerate(raw.splitlines(), 1):
        try:
            card = card_fields(json.loads(line))
            if card['id'] in cards:
                raise ValueError('duplicate card ID')
        except (ValueError, TypeError) as error:
            raise ValueError(f'pending.jsonl line {number}: {error}') from error
        cards[card['id']] = card
    return list(cards.values())


class SwipeStore:
    def __init__(self, root, cache, home=None):
        self.root = Path(root).expanduser()
        self.home = Path(home or Path.home()).expanduser()
        self.cache = Path(cache).expanduser()
        self.lock = threading.RLock()
        self.rows = []
        self.by_id = {}
        self.cursors = {0: (0, digest(b""))}
        self.unterminated = set()
        self.file_state = {}
        self.journal_ready = False
        self.dirty_log = None
        self.last_deck = {'version': '', 'cards': []}
        try:
            self.last_deck = json.loads(self.cache.read_bytes())
        except (OSError, ValueError):
            pass

    def conflicts(self, prefix):
        return any(path.name.lower().startswith(prefix) and 'conflicted copy' in path.name.lower()
                   for path in self.root.glob('*.jsonl'))

    def image(self, name):
        directory = (self.root / 'media').resolve()
        path = directory / name
        if path.resolve().parent != directory or path.suffix.lower() not in IMAGE_TYPES:
            raise ValueError('invalid media path')
        with path.open('rb') as stream:
            body = stream.read(MAX_MEDIA + 1)
        if len(body) > MAX_MEDIA:
            raise ValueError('media exceeds size limit')
        return body, IMAGE_TYPES[path.suffix.lower()]

    def media(self, name, revision):
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_. -]{0,149}', name) or not REV.fullmatch(revision):
            raise ValueError('invalid media reference')
        body, kind = self.image(name)
        if digest(body) != revision:
            raise ValueError('media changed')
        return body, kind

    def deck(self):
        with self.lock:
            try:
                if self.conflicts('pending'):
                    raise ValueError('Dropbox has a conflicted copy of pending.jsonl')
                pending = self.root / 'pending.jsonl'
                with pending.open('rb') as stream:
                    before = os.fstat(stream.fileno())
                    raw = stream.read(4 * 1024 * 1024 + 1)
                    after = os.fstat(stream.fileno())
                if len(raw) > 4 * 1024 * 1024:
                    raise ValueError('pending.jsonl exceeds size limit')
                if (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size):
                    raise ValueError('pending.jsonl changed while reading')
                cards = parse_deck(raw)
                media = {}
                for card in cards:
                    refs = {}
                    for name in card.get('media', []):
                        if name not in media:
                            media[name] = digest(self.image(name)[0])
                        refs[name] = media[name]
                    card['rev'] = card_revision(card, refs)
                    if refs:
                        card['mediaRevs'] = refs
                    # Not part of the revision: a file copied over later just becomes a link.
                    if missing := missing_links(card, self.home):
                        card['missing'] = missing
                data = encoded(cards)
                version = digest(data)
                if version != self.last_deck['version']:
                    deck = {'version': version, 'cards': cards}
                    self.cache.parent.mkdir(parents=True, exist_ok=True)
                    temp = self.cache.with_suffix('.tmp')
                    temp.write_bytes(encoded(deck))
                    temp.replace(self.cache)
                    self.last_deck = deck
                return self.last_deck | {'warning': ''}
            except (OSError, ValueError) as error:
                message = str(error) if isinstance(error, ValueError) else 'Pending deck or media is unavailable'
                return self.last_deck | {'warning': message}

    def load_journal(self):
        """Rebuild the cursor from disk. Quarantine only unterminated bytes in the newest file."""
        if self.conflicts('decisions-'):
            raise JournalError('Dropbox has a conflicted decision log')
        logs = sorted(path for path in self.root.glob('decisions-*.jsonl') if MONTH.fullmatch(path.name))
        state = {path: signature(stat) for path in logs if (stat := path.stat())}
        if self.journal_ready and state == self.file_state:
            return
        rows = []
        unterminated = set()
        for path in logs:
            with path.open('r+b' if self.dirty_log == path else 'rb') as stream:
                if self.dirty_log == path:
                    os.fsync(stream.fileno())
                raw = stream.read()
            stat = path.stat()
            if state[path] != signature(stat):
                raise JournalError(f'{path.name} changed while reading')
            if raw and not raw.endswith(b'\n'):
                end = raw.rfind(b'\n') + 1
                partial = raw[end:]
                try:
                    json.loads(partial)
                except (UnicodeDecodeError, ValueError):
                    if path != logs[-1]:
                        raise JournalError(f'Incomplete history in {path.name}')
                    quarantine = path.with_suffix(f'.{digest(partial)}.partial')
                    with quarantine.open('wb') as stream:
                        stream.write(partial)
                        stream.flush()
                        os.fsync(stream.fileno())
                    with path.open('r+b') as stream:
                        stat = path.stat()
                        if state[path] != signature(stat):
                            raise JournalError(f'{path.name} changed while reading')
                        stream.truncate(end)
                        stream.flush()
                        os.fsync(stream.fileno())
                    raw = raw[:end]
                    stat = path.stat()
                    state[path] = signature(stat)
                else:
                    unterminated.add(path)
            for number, line in enumerate(raw.splitlines(), 1):
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict) or not token(row.get('id')) or type(row.get('seq')) is not int:
                        raise ValueError
                except ValueError as error:
                    raise JournalError(f'Invalid history in {path.name} line {number}') from error
                rows.append(row)
        rows.sort(key=lambda row: row['seq'])
        ids = {row['id']: row for row in rows}
        if (len(ids) != len(rows) or len({row['seq'] for row in rows}) != len(rows)
                or any(not 0 < row['seq'] < 2**53 for row in rows)):
            raise JournalError('Invalid event sequence or duplicate event IDs')
        for row in rows:
            try:
                expected = self.event(row, row['seq'] - 1)
                if any(row.get(field) != value for field, value in expected.items()):
                    raise ValueError
            except (TypeError, ValueError) as error:
                raise JournalError(f"Malformed event at sequence {row['seq']}") from error
        self.rows, self.by_id, self.file_state = rows, ids, state
        self.unterminated = unterminated
        self.cursors = {0: (0, digest(b''))}
        self.index_cursors(rows)
        self.journal_ready = True
        self.dirty_log = None

    def index_cursors(self, rows):
        # A cursor identifies the exact journal prefix, even after rows are removed or replaced.
        index, head = next(reversed(self.cursors.values()))
        for row in rows:
            index += 1
            head = digest(head.encode() + encoded(row))
            self.cursors[row['seq']] = index, head

    def event(self, row, max_seen=None):
        if not isinstance(row, dict) or not token(row.get('id')) or not token(row.get('device')):
            raise ValueError('invalid event or device ID')
        op, seen = row.get('op'), row.get('seen')
        if max_seen is None:
            max_seen = 2**53 - 1
        if op not in ('vote', 'comment', 'skip', 'undo', 'archive', 'unarchive', 'undecide', 'flag', 'unflag') or type(seen) is not int or not 0 <= seen <= max_seen:
            raise ValueError('invalid operation or sync cursor')
        event = {key: row[key] for key in ('id', 'device', 'op', 'seen')}
        event['time'] = string(row.get('time'), 40, True)
        if dt.datetime.fromisoformat(event['time']).utcoffset() is None:
            raise ValueError('event time needs a time zone')
        snapshot = card_fields(row.get('snapshot'))
        refs = row['snapshot'].get('mediaRevs', {})
        if (not isinstance(refs, dict) or set(refs) != set(snapshot.get('media', []))
                or any(not isinstance(value, str) or not REV.fullmatch(value) for value in refs.values())):
            raise ValueError('invalid snapshot media')
        revision = card_revision(snapshot, refs)
        if revision != row.get('rev'):
            raise ValueError('event revision does not match its snapshot')
        event.update(card=snapshot['id'], rev=revision, question=snapshot['question'],
                     snapshot=snapshot | {'rev': revision, **({'mediaRevs': refs} if refs else {})})
        if op == 'vote':
            key = row.get('option')
            if key not in ('a', 'b', 'equal'):
                raise ValueError('unknown option')
            event.update(option=key, answer=snapshot[key] if key != 'equal' else 'Equal')
        if op == 'comment':
            event['comment'] = string(row.get('comment'), 12000)
        if op == 'undo':
            if not token(row.get('target')):
                raise ValueError('invalid undo target')
            event['target'] = row['target']
        return event

    def sync(self, since, batch=(), head=None, *, browser_device_id=None, device_name=None):
        """Acknowledge only after fsync. IDs deduplicate requests even after a process restart."""
        with self.lock:
            self.load_journal()
            if not 0 <= since < 2**53:
                raise ValueError('invalid cursor')
            prefix = self.cursors.get(since)
            reset = prefix is None or (head is not None and head != prefix[1])
            start, _ = self.cursors[0] if reset else prefix
            last = self.rows[-1]['seq'] if self.rows else 0
            incoming, acks = {}, []
            now = dt.datetime.now(dt.timezone.utc)
            for raw in batch:
                event = self.event(raw)
                key = event['id']
                old = incoming.get(key) or self.by_id.get(key)
                if old:
                    if any(old.get(field) != value for field, value in event.items() if field != 'seen'):
                        raise ValueError('event ID already has different content')
                else:
                    seen = self.cursors.get(event['seen'])
                    basis = raw.get('basis')
                    if not seen or (basis is not None and basis != seen[1]) or (reset and basis is None):
                        event['seen'] = 0
                    if event['op'] == 'undo':
                        target = incoming.get(event['target']) or self.by_id.get(event['target'])
                        if not target:
                            # Its target may have been removed while this device was offline.
                            event['orphaned'] = True
                        elif target['op'] == 'undo' or any(target[k] != event[k] for k in ('device', 'card', 'rev')):
                            raise ValueError('invalid undo target')
                    event.update(seq=last + len(incoming) + 1, accepted=now.isoformat())
                    if browser_device_id:
                        event['browser_device_id'] = browser_device_id
                    if device_name:
                        event['device_name'] = device_name
                    incoming[key] = event
                acks.append(key)
            if incoming:
                month = max([now.strftime('%Y-%m'), *(MONTH.fullmatch(p.name)[1] for p in self.file_state)])
                path = self.root / f'decisions-{month}.jsonl'
                self.root.mkdir(parents=True, exist_ok=True)
                previous = self.file_state.get(path)
                with path.open('ab' if previous else 'xb') as stream:
                    if previous and signature(path.stat()) != previous:
                        raise JournalError(f'{path.name} changed before writing; retry')
                    self.dirty_log = path
                    self.journal_ready = False
                    if path in self.unterminated:
                        stream.write(b'\n')
                    stream.write(b''.join(encoded(row) + b'\n' for row in incoming.values()))
                    stream.flush()
                    os.fsync(stream.fileno())
                if previous is None and os.name != 'nt':
                    fd = os.open(self.root, os.O_RDONLY)
                    try:
                        os.fsync(fd)
                    finally:
                        os.close(fd)
                stat = path.stat()
                self.file_state[path] = signature(stat)
                self.unterminated.discard(path)
                self.index_cursors(incoming.values())
                self.rows.extend(incoming.values())
                self.by_id.update(incoming)
                self.journal_ready = True
                self.dirty_log = None
            rows = self.rows[start:start + PAGE_SIZE]
            cursor = rows[-1]['seq'] if rows else (0 if reset else since)
            return {'events': rows, 'cursor': cursor, 'head': self.cursors[cursor][1],
                    'more': start + len(rows) < len(self.rows), 'ack': acks, 'reset': reset}
