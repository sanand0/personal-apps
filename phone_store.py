"""Phone: read-only views of Anand's Android phone, for /phone/.

Two sources, because neither is enough alone:
- Live: one SSH session to Termux on the phone (battery, notifications, calls, recent files), only when a reader asks.
  Nothing polls, to spare the phone's battery. The last answer is kept, so an unreachable phone still shows something.
- Archive: phonesync's JSONL files (~/Documents/data/phone-*/), which Graphene copies here hourly. History, but it lags.
"""
import datetime as dt
import json
import hashlib
import mimetypes
import os
import re
import secrets
import shlex
import subprocess
import sys
import threading
import time
from collections import Counter
from contextlib import contextmanager
from pathlib import Path

GIT_SSH = Path('C:/Program Files/Git/usr/bin/ssh.exe')  # Windows: the client whose access to the phone is set up
WHATSAPP = 'Android/media/com.whatsapp/WhatsApp/Media/'
LIVE_FOLDERS = ('DCIM', 'Download', 'Recordings', 'Pictures', 'Documents', 'Movies')
# WhatsApp's folder takes ~6 s to walk on the phone, so its files come from the inventory only.
FOLDERS = tuple(f + '/' for f in LIVE_FOLDERS) + (WHATSAPP,)
EXPORTS = {name: f'Documents/PhoneSync/{folder}/' for name, folder in (('readera', 'ReadEra'), ('antennapod', 'AntennaPod'))}
THUMB_BATCH = 8  # per SSH session, so a live check never waits long behind thumbnails (about 0.2 s each)
LIVE_TTL = 10  # s: a double refresh reuses the answer
BUCKET = 1800  # s: usage is summed per half hour, so the browser can group it by its own days (India is UTC+5:30)
NOT_APPS = {'com.miui.home', 'com.android.systemui', 'com.mi.android.globallauncher'}
CALL_TYPES = {1: 'in', 2: 'out', 3: 'missed', 5: 'rejected', 6: 'blocked',
              'INCOMING': 'in', 'OUTGOING': 'out', 'MISSED': 'missed', 'REJECTED': 'rejected', 'BLOCKED': 'blocked'}
# Shown in the page. Anything else downloads: phone files are untrusted, so none may run as a page here.
INLINE = re.compile(r'^(image/(?!svg)|video/|audio/)')

# Android kills an app's processes once it has more than 32, and that takes Termux's SSH server down with it. Termux idles at
# about 17, so run one command at a time in one SSH session, and call Termux:API's binary rather than its shell wrappers.
# 12 wrappers at once did kill it (29 Dec 2026); two at once reached 29.
API = '"$PREFIX/libexec/termux-api"'
LIVE_COMMANDS = {
    'notifications': f'{API} NotificationList',
    'battery': f'{API} BatteryStatus',
    'calls': f'{API} CallLog --ei offset 0 --ei limit 400',
    'sms': 'termux-sms-list -l 200',  # its wrapper adds a dozen settings
    'volume': f'{API} Volume',
    'wifi': f'{API} WifiConnectionInfo',
    'location': f'{API} Location --es provider network --es request last',
    'tz': 'date +%z',
    'storage': 'df -k /sdcard',
    'files': 'find ' + ' '.join(LIVE_FOLDERS) + r" -type f -not -path '*/.*' -printf '%T@\t%s\t%p\n'",
}


class PhoneError(Exception):
    """The phone can't be reached or refused; the message is for the reader."""


def live_script(marker: str) -> str:
    """Run the commands in turn, printing each result after a marker line."""
    return "cd /sdcard\n" + ''.join(f"printf '\\n%s %s\\n' {marker} {name}; timeout 12 {command} </dev/null 2>/dev/null\n"
                                    for name, command in LIVE_COMMANDS.items())


def ms(text: str, zone: str = '+0000') -> int | None:
    """Termux prints the phone's local time with no zone; `zone` is the phone's `date +%z`."""
    try:
        when = dt.datetime.fromisoformat(text)
    except (TypeError, ValueError):
        return None
    if when.tzinfo is None:
        sign = -1 if zone.startswith('-') else 1
        when = when.replace(tzinfo=dt.timezone(sign * dt.timedelta(hours=int(zone[1:3]), minutes=int(zone[3:5]))))
    return int(when.timestamp() * 1000)


def seconds(clock: str) -> int:
    total = 0
    for part in str(clock or 0).split(':'):
        total = total * 60 + int(part or 0)
    return total


def digits(number: str) -> str:
    """The last 10 digits identify a number, with or without its country code. Short sender IDs stay whole."""
    only = re.sub(r'\D', '', number or '')
    return only[-10:] if len(only) >= 8 else (number or '').strip()


def call(when, kind, name, number, duration, sim) -> dict:
    name = (name or '').strip()
    spam = bool(re.search(r'\bspam\b', name, re.I))
    name = re.sub(r'^Airtel Warning:\s*SPAM\s*', '', name)
    return {'t': when, 'kind': CALL_TYPES.get(kind, str(kind).lower()), 'name': '' if digits(name) == digits(number) else name,
            'number': number or '', 'secs': duration, 'sim': str(sim or ''), 'spam': spam}


def parse_live(text: str, marker: str) -> dict:
    """Turn the script's output into a snapshot. A failed command becomes an entry in `errors`, not a failed snapshot."""
    raw, name = {}, None
    for line in text.split('\n'):  # not splitlines(): messages can hold U+2028 and similar
        if line.startswith(marker + ' '):
            name = line[len(marker) + 1:]
            raw[name] = []
        elif name:
            raw[name].append(line)
    if not raw:
        raise PhoneError('The phone answered, but sent nothing back')
    raw = {k: '\n'.join(v).strip() for k, v in raw.items()}
    snap, errors = {}, {}
    for name in LIVE_COMMANDS:
        if name in ('tz', 'storage', 'files'):
            continue
        try:
            value = json.loads(raw.get(name, ''))
            if isinstance(value, dict) and (value.get('error') or value.get('API_ERROR')):
                raise ValueError(value.get('error') or value['API_ERROR'])
            snap[name] = value
        except ValueError as error:
            errors[name] = str(error) if raw.get(name, '').startswith('{') else 'No answer from Termux:API'
    zone = raw.get('tz', '')
    zone = zone if re.fullmatch(r'[+-]\d{4}', zone) else '+0000'
    snap['notifications'] = [
        {'t': ms(n.get('when'), zone), 'app': n.get('packageName', ''), 'title': n.get('title') or '',
         'text': n.get('content') or '\n'.join(n.get('lines') or []), 'key': n.get('key', '')}
        for n in snap.get('notifications') or []]
    snap['calls'] = [call(ms(c.get('date'), zone), c.get('type'), c.get('name'), c.get('phone_number'),
                          seconds(c.get('duration')), c.get('sim_id')) for c in snap.get('calls') or []]
    snap['sms'] = [{'t': ms(m.get('received'), zone), 'from': m.get('number') or m.get('address') or '',
                    'name': m.get('sender') or '', 'text': m.get('body') or '', 'out': m.get('type') == 'sent'}
                   for m in snap.get('sms') or []]
    now = int(time.time() * 1000)
    fix = snap.get('location') or {}
    snap['location'] = {'t': now - fix['elapsedMs'], 'lat': fix['latitude'], 'lon': fix['longitude'],
                        'accuracy': fix.get('accuracy')} if 'latitude' in fix else None
    # Only what the page shows: the raw answer also has the Wi-Fi's hardware address and similar.
    snap['wifi'] = {k: (snap.get('wifi') or {}).get(k) for k in ('ssid', 'supplicant_state', 'rssi')}
    snap['volume'] = {v['stream']: [v['volume'], v['max_volume']] for v in snap.get('volume') or []}
    disk = raw.get('storage', '').splitlines()
    if len(disk) > 1 and len(fields := disk[-1].split()) >= 4:
        snap['storage'] = {'total': int(fields[1]) * 1024, 'free': int(fields[3]) * 1024}
    files = []
    for line in raw.get('files', '').splitlines():
        when, size, path = line.split('\t', 2)
        files.append([path, int(size), int(float(when) * 1000)])
    snap['files'] = sorted(files, key=lambda f: -f[2])
    return snap | {'at': now, 'zone': zone, 'errors': errors}


def discharge(samples: list[list], battery: dict | None, now: int) -> list[list]:
    """[time, charge in µAh] at each check since the phone was last charged, up to 12 hours back. The phone's own reading of
    its current doubles from one minute to the next, so the page works out the drain from these instead."""
    if not battery or battery.get('status') != 'DISCHARGING' or not battery.get('charge_counter'):
        return []
    charge = battery['charge_counter']
    if samples and charge > samples[-1][1] * 1.01:  # charged since the last check
        samples = []
    return [s for s in samples if now - s[0] < 12 * 3600_000][-100:] + [[now, charge]]


def foreground(events: list[tuple]) -> Counter:
    """Seconds each app was on screen per half hour: from an app's resume until its pause, the next app, or screen off."""
    spent, current = Counter(), None

    def close(end):
        package, _, start = current
        while start < end:
            edge = min(end, (start // BUCKET + 1) * BUCKET)
            spent[int(start // BUCKET), package] += edge - start
            start = edge

    for when, kind, package, name in sorted(events, key=lambda e: e[0]):
        if current and (kind != 'ACTIVITY_PAUSED' or current[:2] == (package, name)):
            close(when)
            current = None
        if kind == 'ACTIVITY_RESUMED' and package not in NOT_APPS:
            current = (package, name, when)
    return spent


class PhoneStore:
    def __init__(self, cfg: dict):
        phone = cfg.get('phone') or {}
        self.data = Path(cfg['docs']) / 'data'
        self.host = phone.get('host', 'termux-phone')  # '' turns live access off
        self.ssh = phone.get('ssh') or [str(GIT_SSH) if os.name == 'nt' else 'ssh']
        self.saved = Path(cfg['cache']) / 'phone-live.json'
        self.live_lock = threading.Lock()
        self.session = threading.Lock()  # one SSH session at a time: see LIVE_COMMANDS
        self.archive_lock = threading.Lock()
        self.parsed: dict[str, tuple] = {}
        self.thumbs = Path(cfg['cache']) / 'phone-thumbs'
        self.thumb_ready = threading.Condition()
        self.thumb_queue: dict[str, Path] = {}  # path on the phone → where its thumbnail goes
        self.thumb_busy = False
        self.listed: tuple = (None, [], {})
        self.snap: dict | None = None
        self.tried = 0.0
        self.error = ''

    # ------------------------------------------------------------ live

    @contextmanager
    def run(self, script: str):
        """An SSH process running `script`, ended when the block ends."""
        if not self.host:
            raise PhoneError('Live phone access is off')
        if not self.session.acquire(timeout=30):
            raise PhoneError('The phone is busy sending a file')
        process = None
        try:
            process = self.start(script)
            yield process
        finally:
            if process:
                process.kill()
                process.communicate()
            self.session.release()

    def start(self, script: str):
        flags = subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
        # bash reads the script from stdin: the phone's login shell is Fish, which quotes differently.
        process = subprocess.Popen(
            [*self.ssh, '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=6', self.host, 'exec bash -s'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=flags,
            env=os.environ | {'HOME': str(Path.home())})  # a scheduled task has no HOME, where Git's ssh looks for keys
        try:
            process.stdin.write(script.encode())
            process.stdin.close()
        except OSError:
            pass  # ssh already gave up; its stderr says why
        process.stdin = None  # so communicate() doesn't flush it again
        return process

    @staticmethod
    def reason(stderr: str) -> str:
        if re.search(r'timed out|no route|unreachable|resolve', stderr, re.I):
            return 'The phone is offline, or Tailscale is off on it'
        if 'refused' in stderr:
            return 'The phone is online, but its Termux SSH server has stopped'
        if re.search(r'permission denied|host key', stderr, re.I):
            return 'The phone refused this computer’s key'
        return 'The phone did not answer'

    def last(self) -> dict:
        """The latest snapshot without contacting the phone."""
        if self.snap is None:
            try:
                self.snap = json.loads(self.saved.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                self.snap = {}
        return self.snap

    def live(self, cached=False) -> dict:
        if not cached:
            with self.live_lock:  # readers who arrive meanwhile wait, then share this answer
                if time.time() - self.tried >= LIVE_TTL:
                    self.fetch()
        snap = self.last()
        shown = {k: v for k, v in snap.items() if k not in ('calls', 'sms', 'files')}
        return shown | {'ok': bool(snap) and not self.error, 'error': self.error, 'files': snap.get('files', [])[:40],
                        # The newest export on the phone, which may not have been synced yet
                        'exports': {name: max((f[2] for f in snap.get('files', []) if f[0].startswith(folder)), default=None)
                                    for name, folder in EXPORTS.items()}}

    def fetch(self):
        marker = secrets.token_hex(16)  # a notification's text can't forge it
        try:
            with self.run(live_script(marker)) as process:
                try:
                    out, err = process.communicate(timeout=60)
                except subprocess.TimeoutExpired:
                    raise PhoneError('The phone took too long to answer') from None
            if marker.encode() not in out:
                raise PhoneError(self.reason(err.decode('utf-8', 'replace')))
            snap = parse_live(out.decode('utf-8', 'replace'), marker)
            snap['drain'] = discharge(self.last().get('drain', []), snap.get('battery'), snap['at'])
            self.snap, self.error = snap, ''
            self.saved.parent.mkdir(parents=True, exist_ok=True)
            temp = self.saved.with_suffix('.tmp')
            temp.write_text(json.dumps(self.snap, ensure_ascii=False), encoding='utf-8')
            temp.replace(self.saved)
        except PhoneError as error:
            self.error = str(error)
        except OSError:
            self.error = 'This computer could not start SSH'
        self.tried = time.time()

    # ------------------------------------------------------------ archive

    def root(self) -> Path | None:
        return max((p.parent for p in self.data.glob('phone-*/manifest.json')), key=lambda p: (p / 'manifest.json').stat().st_mtime,
                   default=None)

    def manifest(self) -> dict:
        root = self.root()
        return json.loads((root / 'manifest.json').read_text(encoding='utf-8')) if root else {}

    def source(self, name: str, parse, empty):
        """`parse(lines)` of one source's file, kept until the manifest names another: names carry a content hash."""
        with self.archive_lock:
            root = self.root()
            listed = root and self.manifest()['sources'].get(name)
            if not listed:
                return empty
            path = root / Path(listed['path']).name
            if not path.exists():
                # The hourly copy can deliver the manifest before a file it names. Older copies stay, so use the newest.
                path = max(root.glob(f'{name}--*.jsonl'), key=lambda p: p.stat().st_mtime, default=None)
                if not path:
                    return empty
            key = f'{path}'
            if self.parsed.get(name, ('',))[0] != key:
                with path.open('rb') as lines:
                    self.parsed[name] = key, parse(lines)
            return self.parsed[name][1]

    def sync(self) -> dict:
        """When each source last synced, from the run reports."""
        root = self.root()
        if not root:
            return {'sources': {}, 'runs': [], 'arrived': None}
        manifest, runs, sources = self.manifest(), [], {}
        for path in (root / 'runs').glob('*.json'):
            try:
                run = json.loads(path.read_text(encoding='utf-8'))
                runs += [run] if run.get('started') else []  # migrations have no start time, and read nothing new
            except (OSError, ValueError):
                continue  # half-copied; the next hourly sync completes it
        runs.sort(key=lambda r: r['started'])
        for run in runs:
            for name, state in (run.get('sources') or {}).items():
                if state.get('status') == 'ok':
                    sources[name] = {'ok': ms(run['started']), 'export': state.get('export'), 'total': state.get('total')}
        for name, listed in manifest['sources'].items():
            sources.setdefault(name, {})['rows'] = listed.get('rows')
        recent = [{'t': ms(r['started']), 'transport': r.get('transport') or 'adb',
                   'sources': {k: v.get('added', 0) + v.get('changed', 0) for k, v in (r.get('sources') or {}).items() if v.get('status') == 'ok'},
                   'failed': [k for k, v in (r.get('sources') or {}).items() if v.get('status') not in ('ok', 'skipped', 'unavailable')]}
                  for r in runs[-12:]]
        # Every sync adds files here, so the folder changes when its data reaches this computer.
        return {'sources': sources, 'runs': recent[::-1], 'arrived': int(root.stat().st_mtime * 1000)}

    def usage(self) -> dict:
        def parse(lines):
            screen, unlocks, buzzes, first, final = [], Counter(), Counter(), None, None
            for line in lines:
                if b'"kind":"summary"' in line or b'STANDBY_BUCKET' in line:
                    continue
                event = json.loads(line)['data']
                kind, package, when = event.get('type'), event.get('package', ''), event['timestamp_ms'] / 1000
                first, final = min(first or when, when), max(final or when, when)
                if kind in ('ACTIVITY_RESUMED', 'ACTIVITY_PAUSED', 'SCREEN_NON_INTERACTIVE', 'DEVICE_SHUTDOWN'):
                    screen.append((when, kind, package, event.get('class', '')))
                elif kind == 'KEYGUARD_HIDDEN':
                    unlocks[int(when // BUCKET)] += 1
                elif kind == 'NOTIFICATION_INTERRUPTION':
                    buzzes[int(when // BUCKET), package] += 1
            spent = foreground(screen)
            apps = sorted({p for _, p in spent} | {p for _, p in buzzes})
            index = {p: i for i, p in enumerate(apps)}
            return {'from': int(first * 1000) if first else None, 'to': int(final * 1000) if final else None,
                    'bucket': BUCKET, 'apps': apps, 'unlocks': sorted(unlocks.items()),
                    'screen': [[b, index[p], round(s)] for (b, p), s in sorted(spent.items()) if s >= 1],
                    'buzzes': [[b, index[p], n] for (b, p), n in sorted(buzzes.items())]}
        return self.source('app_usage', parse, {'from': None, 'to': None, 'bucket': BUCKET, 'apps': [], 'unlocks': [],
                                                'screen': [], 'buzzes': []})

    def messages(self) -> dict:
        """Calls and SMS, newest first: the phone's own recent list where it has one, the archive before that."""
        def rows(convert):
            return lambda lines: [convert(json.loads(line)['data']) for line in lines]
        calls = self.source('calls', rows(lambda c: call(c['date'], c['type'], c.get('name'), c.get('number'), c.get('duration') or 0,
                                                         c.get('simid') or c.get('subscription_id'))), [])
        sms = self.source('sms', rows(lambda m: {'t': m['date'], 'from': m.get('address') or '', 'name': '', 'text': m.get('body') or '',
                                                 'out': m.get('type') == 2}), [])
        snap = self.last()

        def joined(archive, live):
            live = [r for r in live if r['t']]
            # Both cover the live list's own period, so the archive stops where it starts. Termux drops the milliseconds.
            start = min(r['t'] for r in live) // 1000 * 1000 if live else float('inf')
            return sorted([r for r in archive if r['t'] < start] + live, key=lambda r: -r['t'])
        calls, sms = joined(calls, snap.get('calls', [])), joined(sms, snap.get('sms', []))
        names = {digits(c['number']): c['name'] for c in reversed(calls) if c['name'] and not c['spam']}
        return {'calls': [c | {'name': c['name'] or names.get(digits(c['number']), '')} for c in calls],
                'sms': [m | {'name': m['name'] or names.get(digits(m['from']), '')} for m in sms],
                'smsLive': bool(snap.get('sms')), 'smsError': snap.get('errors', {}).get('sms', ''),
                'callsLive': bool(snap.get('calls'))}

    def files(self) -> list[list]:
        """[path under /sdcard, bytes, modified ms, WhatsApp note], newest first."""
        def parse(lines):
            found = []
            for line in lines:
                if b'"missing_since":null' not in line:
                    continue
                item = json.loads(line)['data']
                path = item['path'].removeprefix('/sdcard/')
                if path.startswith(FOLDERS) and '/.' not in path and 'Stickers/' not in path:
                    found.append([path, item['size'], item['mtime']])
            return found
        inventory, live = self.source('shared_files', parse, []), self.last().get('files')
        notes = self.whatsapp_notes()
        key = id(inventory), id(live), id(notes)
        if self.listed[0] == key:
            return self.listed[1]
        kept = inventory, live, notes  # alive while cached, so their ids can't be reused
        if live:  # it knows about deletions since the inventory
            inventory = [f for f in inventory if f[0].startswith(WHATSAPP)] + live
        rows = sorted(([*f, notes.get(f[0].removeprefix(WHATSAPP), '') if f[0].startswith(WHATSAPP) else ''] for f in inventory),
                      key=lambda f: -f[2])
        self.listed = key, rows, {f[0]: f for f in rows}, kept
        return rows

    def lookup(self, path: str) -> list:
        """The listed file at `path`. Only these can be opened."""
        self.files()
        try:
            return self.listed[2][path]
        except KeyError:
            raise FileNotFoundError(path) from None

    def whatsapp_notes(self) -> dict[str, str]:
        """Which chat a WhatsApp file came from, and its caption."""
        path = self.data / 'whatsapp-phone' / 'index.jsonl'
        if not path.exists():
            return {}
        key = f'{path}{path.stat().st_mtime}'
        if self.parsed.get('whatsapp', ('',))[0] != key:
            with path.open('rb') as lines:
                rows = [json.loads(line) for line in lines]
            self.parsed['whatsapp'] = key, {
                r['file']: ' · '.join(dict.fromkeys(filter(None, (r.get('chat'), r.get('sender'), r.get('caption'))))) for r in rows}
        return self.parsed['whatsapp'][1]

    @contextmanager
    def open_file(self, path: str, start: int = 0, end: int | None = None):
        """(stream of the file from `start`, total bytes). Only files on the current list can be opened."""
        self.lookup(path)
        length = '' if end is None else f' | head -c {end - start + 1}'
        name = shlex.quote('/sdcard/' + path)
        with self.run(f'stat -c %s -- {name} && tail -c +{start + 1} -- {name}{length}\n') as process:
            size = process.stdout.readline().strip()
            if not size.isdigit():
                err = process.stderr.read()
                if b'No such file' in err:
                    raise FileNotFoundError(path)
                raise PhoneError(self.reason(err.decode('utf-8', 'replace')))
            yield process.stdout, int(size)


    # ------------------------------------------------------------ thumbnails

    def thumb(self, path: str) -> bytes:
        """A small JPEG of a photo or video, made on the phone once and kept here. b'' means it can't be made."""
        _, size, when, _ = self.lookup(path)
        target = self.thumbs / f'{hashlib.sha256(f"{path}|{size}|{when}".encode()).hexdigest()[:32]}.jpg'
        with self.thumb_ready:
            if not target.exists():
                self.thumb_queue[path] = target
                if not self.thumb_busy:
                    self.thumb_busy = True
                    threading.Thread(target=self.make_thumbs, daemon=True).start()
                # Dropped from the queue without a file: the phone couldn't be reached.
                self.thumb_ready.wait_for(lambda: target.exists() or path not in self.thumb_queue, timeout=60)
        if not target.exists():
            raise PhoneError('The phone did not send this thumbnail')
        return target.read_bytes()

    def make_thumbs(self):
        self.thumbs.mkdir(parents=True, exist_ok=True)
        while True:
            with self.live_lock:  # let a waiting live check go first
                pass
            with self.thumb_ready:
                batch = list(self.thumb_queue.items())[-THUMB_BATCH:]  # newest requests: what is on screen now
                if not batch:
                    self.thumb_busy = False
                    return
            try:
                self.thumb_batch(batch)
            except (PhoneError, OSError, ValueError) as error:
                print('phone thumbnails:', error, file=sys.stderr, flush=True)
                batch = list(self.thumb_queue.items())  # give up on all: the page shows icons instead
            with self.thumb_ready:
                for path, _ in batch:
                    self.thumb_queue.pop(path, None)
                self.thumb_ready.notify_all()

    def thumb_batch(self, batch: list[tuple[str, Path]]):
        script = 't=$(mktemp); trap \'rm -f "$t"\' EXIT\n'
        for path, _ in batch:
            seek = '-ss 1 ' if file_type(path)[0].startswith('video/') else ''
            script += (f'timeout 15 ffmpeg -v error -nostdin -threads 1 {seek}-i {shlex.quote("/sdcard/" + path)} -frames:v 1 '
                       f'-vf "scale=\'min(320,iw)\':-2" -q:v 5 -f mjpeg - >"$t" 2>/dev/null </dev/null; stat -c %s "$t"; cat "$t"\n')
        with self.run(script) as process:
            for path, target in batch:
                header = process.stdout.readline().strip()
                if not header.isdigit():
                    raise PhoneError(self.reason(process.stderr.read().decode('utf-8', 'replace')))
                image = process.stdout.read(int(header))
                if len(image) != int(header):
                    raise PhoneError('The phone dropped off')
                temp = target.with_suffix('.tmp')
                temp.write_bytes(image)
                with self.thumb_ready:
                    temp.replace(target)
                    self.thumb_ready.notify_all()


def file_type(path: str) -> tuple[str, bool]:
    """(content type, whether the page may show it)."""
    kind = {'.opus': 'audio/ogg', '.m4a': 'audio/mp4', '.webp': 'image/webp'}.get(
        Path(path).suffix.lower()) or mimetypes.guess_type(path)[0] or ''
    return (kind, True) if INLINE.match(kind) else ('application/octet-stream', False)


def route(handler, store: PhoneStore, path: str, query: dict):
    """GET /phone/api/…. Nothing here writes to the phone or the archive."""
    name = path.removeprefix('/phone/api/')
    if name == 'live':
        return handler.json(store.live(cached='cached' in query))
    if name in ('sync', 'usage', 'messages', 'files'):
        return handler.json(getattr(store, name)())
    target = query.get('path', [''])[0]
    if name == 'thumb':
        try:
            image = store.thumb(target)
        except FileNotFoundError:
            return handler.deny(404, 'That file is no longer on the phone')
        except PhoneError as error:
            return handler.deny(503, str(error))
        # The page's link carries the file's time, so a changed file gets a new link.
        return handler.send(200 if image else 404, image, 'image/jpeg', {'Cache-Control': 'private, max-age=31536000, immutable'}, compressible=False)
    if name != 'file':
        return handler.deny(404, 'not found')
    wanted = re.fullmatch(r'bytes=(\d+)-(\d*)', handler.headers.get('Range', ''))
    start, end = (int(wanted[1]), int(wanted[2]) if wanted[2] else None) if wanted else (0, None)
    if end is not None and end < start:
        return handler.deny(416, 'bad range')
    try:
        with store.open_file(target, start, end) as (stream, size):
            send_file(handler, stream, size, target, start, end, partial=bool(wanted), download='download' in query)
    except FileNotFoundError:
        return handler.deny(404, 'That file is no longer on the phone')
    except PhoneError as error:
        return handler.deny(503, str(error))


def send_file(handler, stream, size: int, path: str, start: int, end: int | None, partial: bool, download: bool):
    if start and start >= size:
        return handler.deny(416, 'bad range')
    last = size - 1 if end is None else min(size - 1, end)
    left = last - start + 1
    kind, inline = file_type(path)
    name = ''.join(c if c.isascii() and c.isprintable() and c not in '"\\' else '_' for c in Path(path).name)
    headers = {'Content-Type': kind, 'Content-Length': str(left), 'Accept-Ranges': 'bytes',
               'Content-Disposition': f'{"inline" if inline and not download else "attachment"}; filename="{name}"',
               'Content-Security-Policy': "sandbox; default-src 'none'", 'X-Content-Type-Options': 'nosniff',
               'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'private, max-age=600'}
    if partial:
        headers['Content-Range'] = f'bytes {start}-{last}/{size}'
    handler.send_response(206 if partial else 200)
    for key, value in headers.items():
        handler.send_header(key, value)
    handler.end_headers()
    if handler.command == 'HEAD':
        return
    while left and (chunk := stream.read(min(65536, left))):
        handler.wfile.write(chunk)
        left -= len(chunk)
    if left:  # the phone dropped off mid-file: close, so the browser sees a failed download, not a short file
        handler.close_connection = True
