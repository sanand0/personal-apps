"""Parse and edit ~/Dropbox/notes/@todo.md without disturbing anything it does not need to change.

The file stays the source of truth. `parse()` never rewrites text: `''.join(doc.lines)` is the input, byte for
byte. Every mutation works on whole lines of one task and returns new lines; the caller re-parses.

Structure (see todo/AGENTS.md for the full grammar):

    ## Dec 2026 Queue          month queue heading
    - Queue                    group: Queue | Inbox | Suggested
      - [ ] task line          item at the group's child indent; [ ] [>] [.] [x], or a plain note
        - detail               deeper lines belong to the item above
    ## Dec 2026                month log heading
    - 11 Dec 2026              group: a done date
      - [x] finished task
"""
import datetime as dt
import hashlib
import re
from dataclasses import dataclass, field
from functools import lru_cache

MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
MONTH_NUM = {name: i + 1 for i, name in enumerate(MONTHS)}
DATE = r'(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})'
DATE_RE = re.compile(DATE)
TIME = r'(\d{1,2}(?::\d{2})?\s?(?:am|pm)|\d{1,2}:\d{2})'
HEADING_RE = re.compile(r'^(#{1,6}) +(.*?)\s*$')
MONTH_HEADING_RE = re.compile(r'^## (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4})( Queue)?\s*$')
# Same matches as r'^( *)- (?:\[([ x.>])\] )?(.*?)(\r?\n)?$' with re.S (fuzzed: groups and end), ~5x faster:
# the lazy .*? retried the line end at every character, and every parse runs this on every line.
ITEM_RE = re.compile(r'^( *)- (?:\[([ x.>])\] )?((?:[^\r\n]+|\r(?!\n\n?\Z)|\n(?!\n?\Z))*)(\r?\n)?(?=\n?\Z)')
GROUP_DATE_RE = re.compile(r'^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?' + DATE + r'\.?\s*$')
ID_RE = re.compile(r'\s*<!-- id:([a-z0-9]{4,16}) -->')
ON_RE = re.compile(r'\bOn ' + DATE + r'(?:,? (?:at )?' + TIME + r')?', re.I)
BY_RE = re.compile(r'\bBy ' + DATE + r'(\?)?')
CAPTURE_RE = re.compile(r'^(?:P[0-3]: )?(?:[^\w\s]{1,3} )?' + DATE + r'\.')
PRIORITY_RE = re.compile(r'(?:^|\s)P([0-3]):\s')
SKIP_RE = re.compile(r'^#(SKIP|DROP|Drop|Skip)\b[ :]*')
TAG_RE = re.compile(r'(?<![\w/#&])#([A-Za-z][\w-]*)')
MENTION_RE = re.compile(r'(?<![\w/.])@([A-Za-z][\w-]*)')
RESULT_RE = re.compile(r'#(RESULT|ANS|FAIL)\b:?\s*(.*)$')
AGENTS = ('Codex', 'Claude', 'ChatGPT')
GROUP_KINDS = {'queue': 'Queue', 'inbox': 'Inbox', 'suggested': 'Suggested'}
# Optional queued ideas expire after this many days unless they carry a date commitment or a marker.
EXPIRY_DAYS = 10
# ...but the top of the Queue is what you are working from: its first open items never expire, however old.
# Moving an old idea to the top (in the app or by hand) keeps it alive until newer items push it down.
KEEP_TOP = 20


def parse_date(day, month, year):
    try:
        return dt.date(int(year), MONTH_NUM[month[:3].title()], int(day))
    except (ValueError, KeyError):
        return None


def fmt_date(date):
    return f'{date.day:02d} {MONTHS[date.month - 1]} {date.year}'


def parse_time(text):
    """'9:30', '9am', '5:15 pm' -> (hour, minute)."""
    if not text:
        return None
    m = re.fullmatch(r'(\d{1,2})(?::(\d{2}))?\s?(am|pm)?', text.strip(), re.I)
    if not m:
        return None
    hour, minute, half = int(m[1]), int(m[2] or 0), (m[3] or '').lower()
    if half == 'pm' and hour < 12:
        hour += 12
    if half == 'am' and hour == 12:
        hour = 0
    return (hour, minute) if hour < 24 and minute < 60 else None


def strip_id(text):
    return ID_RE.sub('', text)


@lru_cache(maxsize=16384)
def fingerprint(text):
    """Identity of an un-IDed item: its first line without status, ID comment or spacing."""
    norm = ' '.join(strip_id(text).split())
    return hashlib.sha1(norm.encode('utf-8')).hexdigest()[:12]


@dataclass
class Item:
    start: int              # first line index
    end: int                # one past the last line (including any subtasks)
    indent: int
    state: str | None       # ' ', 'x', '.', '>' or None for a plain note
    text: str               # first line after "- [ ] ", without newline (includes any ID comment)
    section: str            # queue | inbox | suggested | done | other
    group: str              # the group label, e.g. "Queue" or "11 Dec 2026"
    month: str              # "Dec 2026" from the enclosing heading, or ""
    done_date: dt.date | None = None
    id: str | None = None
    fp: str = ''
    meta: dict = field(default_factory=dict)
    queue_rank: int | None = None  # position among open top-level Queue items, newest month first
    parent: 'Item | None' = None
    children: list = field(default_factory=list)

    def own_lines(self, lines):
        if not self.children:
            return lines[self.start + 1:self.end]
        out, pos = [], self.start + 1
        for child in self.children:
            out.extend(lines[pos:child.start])
            pos = child.end
        out.extend(lines[pos:self.end])
        return out

    def body(self, lines):
        return self.own_lines(lines)

    def markdown(self, lines):
        return ''.join(lines[self.start:self.end])


@dataclass
class Group:
    line: int
    end: int
    label: str
    kind: str               # queue | inbox | suggested | done | other
    month: str
    queue_heading: bool     # under "## Mon YYYY Queue"
    child_indent: int = 2
    done_date: dt.date | None = None


@dataclass
class Doc:
    lines: list
    items: list
    groups: list
    headings: list          # (line, level, title)
    newline: str = '\n'

    def text(self):
        return ''.join(self.lines)

    def by_id(self, item_id):
        return [item for item in self.items if item.id == item_id]

    def tasks(self):
        return [item for item in self.items if item.state is not None]


def split_lines(text):
    return text.splitlines(keepends=True)


def indent_of(line):
    return len(line) - len(line.lstrip(' '))


def meta_of(text, body_text=''):
    """Dates, priority, tags and outcome from an item's text. Only the first line carries dates and priority."""
    # Every write re-parses the whole file, yet almost every item is unchanged: cache by text, hand out copies.
    return {k: list(v) if isinstance(v, list) else v for k, v in _meta_of(text, body_text).items()}


@lru_cache(maxsize=16384)
def _meta_of(text, body_text):
    plain = strip_id(text)
    meta = {}
    rest = plain
    if m := SKIP_RE.match(plain):
        meta['skip'] = m[1].upper()
        rest = plain[m.end():]
        # "#SKIP Not interested. P2: 10 Dec ..." → reason up to the original text's start (or first sentence for undated tasks)
        lead = re.search(r'(?:^|(?<=\s))(?:P[0-3]: |' + DATE + r'\.|By |On |@)', rest)
        if lead:
            reason = rest[:lead.start()]
            rest = rest[lead.start():]
        elif dm := re.match(r'^([^.\n]{1,120})\.\s+(?=\S)', rest):
            reason = dm[1]
            rest = rest[dm.end():]
        else:
            reason = ''
        meta['reason'] = reason.strip().rstrip('.').strip()
    if m := PRIORITY_RE.match(' ' + rest[:8]):
        meta['priority'] = int(m[1])
    if m := CAPTURE_RE.match(rest):
        meta['captured'] = parse_date(m[1], m[2], m[3]).isoformat() if parse_date(m[1], m[2], m[3]) else None
    if m := ON_RE.search(plain):
        date = parse_date(m[1], m[2], m[3])
        if date:
            meta['on'] = date.isoformat()
            if t := parse_time(m[4]):
                meta['at'] = f'{t[0]:02d}:{t[1]:02d}'
    if m := BY_RE.search(plain):
        date = parse_date(m[1], m[2], m[3])
        if date:
            meta['by'] = date.isoformat()
            if m[4]:
                meta['estimated'] = True
    words = plain + '\n' + body_text
    tags = sorted({t for t in TAG_RE.findall(words)})
    if tags:
        meta['tags'] = tags
    agents = sorted({a for a in MENTION_RE.findall(plain) if a in AGENTS})
    if agents:
        meta['agents'] = agents
    if m := RESULT_RE.search(plain):
        meta['result'] = m[2].strip()
    if 'PREP' in tags:
        meta['prep'] = True
    return meta


def parse(text):
    lines = split_lines(text)
    newline = '\r\n' if lines and lines[0].endswith('\r\n') else '\n'
    items, groups, headings = [], [], []
    month, queue_heading = '', False
    group = None
    i, n = 0, len(lines)
    indent = [len(line) - len(line.lstrip(' ')) for line in lines]  # once per line, not per look

    def close_group(at):
        if group is not None:
            group.end = at

    while i < n:
        line = lines[i]
        stripped = line.rstrip('\r\n')
        if hm := HEADING_RE.match(stripped):
            close_group(i)
            group = None
            headings.append((i, len(hm[1]), hm[2]))
            if mm := MONTH_HEADING_RE.match(stripped):
                month, queue_heading = f'{mm[1]} {mm[2]}', bool(mm[3])
            else:
                month, queue_heading = '', False
            i += 1
            continue
        m = ITEM_RE.match(line)
        if m and indent[i] == 0 and m[2] is not None:
            close_group(i)
            group = None
        if m and indent[i] == 0 and m[2] is None:
            close_group(i)
            label = m[3].strip()
            kind = 'other'
            done_date = None
            if label in GROUP_KINDS.values():
                kind = label.lower()
            elif gm := GROUP_DATE_RE.match(label):
                done_date = parse_date(gm[1], gm[2], gm[3])
                kind = 'done' if done_date else 'other'
            group = Group(i, i + 1, label, kind, month, queue_heading, done_date=done_date)
            groups.append(group)
            i += 1
            # The group's first deeper item sets the child indent.
            j = i
            while j < n and not lines[j].strip():
                j += 1
            if j < n and indent[j] > 0 and ITEM_RE.match(lines[j]):
                group.child_indent = indent[j]
            continue
        if m and (group is None or indent[i] == group.child_indent):
            ind = indent[i]
            # Item body: deeper lines, and blank lines followed by deeper lines.
            j = i + 1
            while j < n:
                if lines[j].strip() == '':
                    k = j
                    while k < n and lines[k].strip() == '':
                        k += 1
                    if k < n and indent[k] > ind and not HEADING_RE.match(lines[k]):
                        j = k
                        continue
                    break
                if indent[j] > ind:
                    j += 1
                    continue
                break
            content = m[3]
            idm = ID_RE.search(content) if '<!-- id:' in content else None
            section = group.kind if group else 'other'
            glabel = group.label if group else ''
            gmonth = group.month if group else month
            gdone = group.done_date if group else None
            item = Item(i, j, ind, m[2], content, section, glabel, gmonth,
                        done_date=gdone, id=idm[1] if idm else None, fp=fingerprint(content))
            # Subtasks: nested checkbox items one level under a group item (including plain-bullet headings).
            sub_ind = None
            sk = i + 1
            while sk < j:
                if ind < indent[sk] <= ind + 4 and '- [' in lines[sk]:
                    sm = ITEM_RE.match(lines[sk])
                    if sm and sm[2] is not None and (sub_ind is None or indent[sk] == sub_ind):
                        if sub_ind is None:
                            sub_ind = indent[sk]
                        sj = sk + 1
                        while sj < j:
                            if lines[sj].strip() == '':
                                p = sj
                                while p < j and lines[p].strip() == '':
                                    p += 1
                                if p < j and indent[p] > sub_ind:
                                    sj = p
                                    continue
                                break
                            if indent[sj] > sub_ind:
                                sj += 1
                                continue
                            break
                        sc = sm[3]
                        sidm = ID_RE.search(sc) if '<!-- id:' in sc else None
                        sub = Item(sk, sj, sub_ind, sm[2], sc, section, glabel, gmonth,
                                   done_date=gdone, id=sidm[1] if sidm else None, fp=fingerprint(sc), parent=item)
                        sub.meta = meta_of(sc, ''.join(lines[sk + 1:sj]))
                        item.children.append(sub)
                        sk = sj
                        continue
                sk += 1
            item.meta = meta_of(content, ''.join(item.own_lines(lines)))
            items.append(item)
            items.extend(item.children)
            i = j
            continue
        i += 1
    close_group(n)
    for rank, item in enumerate(i for i in items if i.parent is None and i.section == 'queue' and is_open(i)):
        item.queue_rank = rank
    return Doc(lines, items, groups, headings, newline)


# ---------------------------------------------------------------- derived views

def expired(item, today, days=EXPIRY_DAYS, top=KEEP_TOP):
    """Optional queued ideas expire; commitments, reminders, preparation, the top of the Queue, Inbox and Suggested never do."""
    meta = item.meta
    if item.state not in (' ', '>', '.', None) or item.section != 'queue' or 'skip' in meta:
        return False
    if any(k in meta for k in ('by', 'on', 'prep')) or 'KEEP' in meta.get('tags', ()):
        return False
    if item.parent is not None:
        return expired(item.parent, today, days=days, top=top)
    if item.queue_rank is not None and item.queue_rank < top:
        return False
    if any(is_open(c) and (any(k in c.meta for k in ('by', 'on', 'prep')) or 'KEEP' in c.meta.get('tags', ()))
           for c in item.children):
        return False
    captured = meta.get('captured')
    if captured:
        return dt.date.fromisoformat(captured) + dt.timedelta(days=days) < today
    # Undated ideas in an earlier month's queue count from that month's last day.
    if item.month and item.month != month_label(today):
        mon, year = item.month.split()
        start = dt.date(int(year), MONTH_NUM[mon], 1)
        last = (start + dt.timedelta(days=32)).replace(day=1) - dt.timedelta(days=1)
        return last + dt.timedelta(days=days) < today
    return False


def deferred(item, today):
    """A task captured on a future date stays out of lists and away from agents until that day. Mirrors model.js isDeferred."""
    if not is_open(item):
        return False
    captured = item.meta.get('captured')
    if captured:
        return captured > today.isoformat()
    if item.parent is not None and not any(k in item.meta for k in ('by', 'on')):
        p_cap = item.parent.meta.get('captured')
        return bool(p_cap) and p_cap > today.isoformat() if item.parent.state is None else deferred(item.parent, today)
    return False


def parent_allows_open(parent):
    return parent.state in (' ', '>', '.', None) and 'skip' not in parent.meta and parent.section in ('queue', 'inbox', 'suggested')


def is_open(item):
    if item.parent is not None and not parent_allows_open(item.parent):
        return False
    return item.state in (' ', '>', '.') and 'skip' not in item.meta and item.section in ('queue', 'inbox', 'suggested')


# ---------------------------------------------------------------- mutations (return new lines)

def first_line(item, lines):
    return lines[item.start]


def replace_first_line(lines, item, new_text=None, state=None):
    """Rewrite one item's first line, keeping its indent, newline and anything not named."""
    line = lines[item.start]
    m = ITEM_RE.match(line)
    nl = m[4] or ''
    st = item.state if state is None else state
    text = item.text if new_text is None else new_text
    box = f'[{st}] ' if st is not None else ''
    out = list(lines)
    out[item.start] = ' ' * item.indent + '- ' + box + text + nl
    return out


def with_id(text, item_id):
    if ID_RE.search(text):
        return ID_RE.sub(f' <!-- id:{item_id} -->', text, count=1)
    return text.rstrip() + f' <!-- id:{item_id} -->'


def reindent(block_lines, old, new, newline):
    """Shift an item's lines from one child indent to another."""
    out = []
    for line in block_lines:
        if line.strip() == '':
            out.append(line)
        elif indent_of(line) >= old:
            out.append(' ' * new + line[old:])
        else:
            out.append(' ' * new + line.lstrip(' '))
    if out and not out[-1].endswith(('\n', '\r')):
        out[-1] += newline
    return out


def remove(lines, item):
    return lines[:item.start] + lines[item.end:]


def insert(lines, at, block, newline='\n'):
    out = list(lines)
    if at > 0 and at == len(out) and not out[-1].endswith(('\n', '\r')):
        out[-1] += newline
    out[at:at] = block
    return out


def month_label(date):
    return f'{MONTHS[date.month - 1]} {date.year}'


def find_heading(doc, title):
    for line, level, text in doc.headings:
        if level == 2 and text == title:
            return line
    return None


def section_end(doc, line):
    """Index of the next level-1/2 heading after `line`, or end of file."""
    for hline, level, _ in doc.headings:
        if hline > line and level <= 2:
            return hline
    return len(doc.lines)


def ensure_group(doc, kind, today):
    """Return (lines, insert_at, child_indent) for the top of the current group of this kind, creating its heading and
    group bullet when missing. kind: queue | inbox | suggested | done."""
    nl = doc.newline
    lines = list(doc.lines)
    label_month = month_label(today)
    if kind == 'done':
        label = fmt_date(today)
        for g in doc.groups:
            if g.kind == 'done' and g.done_date == today:
                return lines, g.line + 1, g.child_indent
        head = find_heading(doc, label_month)
        if head is None:
            qh = find_heading(doc, label_month + ' Queue')
            at = section_end(doc, qh) if qh is not None else first_month_heading(doc)
            block = [f'## {label_month}{nl}', nl, f'- {label}{nl}', nl]
            lines = insert(lines, at, block, nl)
            return lines, at + 3, 2
        # Newest date group goes first under the month heading.
        at = head + 1
        while at < len(lines) and lines[at].strip() == '':
            at += 1
        block = [f'- {label}{nl}']
        lines = insert(lines, at, block, nl)
        return lines, at + 1, 2
    name = GROUP_KINDS[kind]
    qh = find_heading(doc, label_month + ' Queue')
    if qh is None:
        # Legacy months keep "- Queue" under "## Mon YYYY"; use that if it is the current month.
        for g in doc.groups:
            if g.kind == kind and g.month == label_month:
                return lines, g.line + 1, g.child_indent
        at = first_month_heading(doc)
        block = [f'## {label_month} Queue{nl}', nl, f'- {name}{nl}', nl]
        lines = insert(lines, at, block, nl)
        return lines, at + 3, 2
    for g in doc.groups:
        if g.kind == kind and g.month == label_month and g.queue_heading:
            return lines, g.line + 1, g.child_indent
    # Add the group in canonical order: Queue, Suggested, Inbox.
    order = ['queue', 'suggested', 'inbox']
    end = section_end(doc, qh)
    at = end
    for g in doc.groups:
        if g.line > qh and g.line < end and g.kind in order and order.index(g.kind) > order.index(kind):
            at = g.line
            break
    else:
        # After the last group in this section, trimming trailing blanks.
        while at - 1 > qh and lines[at - 1].strip() == '':
            at -= 1
        block = [nl, f'- {name}{nl}']
        lines = insert(lines, at, block, nl)
        return lines, at + 2, 2
    block = [f'- {name}{nl}', nl]
    lines = insert(lines, at, block, nl)
    return lines, at + 1, 2


def first_month_heading(doc):
    for line, level, text in doc.headings:
        if level == 2 and MONTH_HEADING_RE.match('## ' + text):
            return line
    return len(doc.lines)


def task_block(text, state, indent, newline):
    """Markdown for a new item: first line plus optional detail lines (already relative to the item)."""
    rows = text.replace('\r\n', '\n').split('\n')
    while rows and not rows[-1].strip():
        rows.pop()
    first = rows[0].strip() if rows else ''
    box = f'[{state}] ' if state is not None else ''
    out = [' ' * indent + '- ' + box + first + newline]
    if len(rows) > 1:
        # Details keep their relative indentation below the item.
        body = rows[1:]
        base = min((indent_of(r) for r in body if r.strip()), default=0)
        for r in body:
            out.append((' ' * (indent + 2) + r[base:] if r.strip() else '') + newline)
    return out


def parse_capture(text):
    """Split pasted Markdown into separate items. A top-level list keeps nested lines as details."""
    rows = text.replace('\r\n', '\n').strip('\n').split('\n')
    bullets = [r for r in rows if re.match(r'^\s*(?:[-*+]|\d+[.)])\s+', r)]
    if not bullets:
        return [text.strip()] if text.strip() else []
    base = min(indent_of(r) for r in bullets)
    items, current = [], None
    for r in rows:
        if not r.strip():
            if current is not None:
                current.append('')
            continue
        m = re.match(r'^(\s*)(?:[-*+]|\d+[.)])\s+(?:\[[ xX.>]\]\s+)?(.*)$', r)
        if m and indent_of(r) == base:
            current = [m[2]]
            items.append(current)
        elif current is None:
            current = [r.strip()]
            items.append(current)
        else:
            current.append(r[base:] if indent_of(r) >= base else r.strip())
    return ['\n'.join(rows_).rstrip() for rows_ in items if rows_ and rows_[0].strip()]


def key_of(item):
    if item.id:
        return item.id
    if item.parent is not None:
        return f'fp:{key_of(item.parent)}:{item.fp}'
    return 'fp:' + item.fp


def item_json(item, lines, today=None):
    """What the browser and agents see for one item."""
    data = {'key': key_of(item), 'id': item.id, 'fp': item.fp, 'state': item.state,
            'text': strip_id(item.text), 'body': ''.join(item.own_lines(lines)),
            'section': item.section, 'group': item.group, 'month': item.month, 'line': item.start + 1,
            'indent': item.indent, **item.meta}
    if item.parent is not None:
        p = item.parent
        data['parent'] = key_of(p)
        data['parent_text'] = strip_id(p.text)
        data['parent_open'] = parent_allows_open(p)
        if p.state is None:
            data['parent_note'] = True
        p_def = (bool(p.meta.get('captured')) and p.meta['captured'] > today.isoformat()) if (today and p.state is None) else (today and deferred(p, today))
        if p_def:
            data['parent_deferred'] = True
    mentions = sorted(set(MENTION_RE.findall(strip_id(item.text))))
    if mentions:
        data['mentions'] = mentions
    if item.done_date:
        data['done'] = item.done_date.isoformat()
    if today and expired(item, today):
        data['expired'] = True
    return data
