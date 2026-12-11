#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# ///
"""Import Google Tasks into TODO. Reads Google; never writes to it.

  gtasks.py fetch                 save a full snapshot (completed and hidden included) as a backup; prints its path
  gtasks.py preview [SNAPSHOT]    the plan: what goes where, counts, unsupported fields. Writes nothing.
  gtasks.py import SNAPSHOT       apply the plan once (idempotent by Google task ID); records a batch in the ledger
  gtasks.py reconcile             compare the latest snapshot's counts with what TODO now holds
  gtasks.py rollback BATCH        remove that batch's Inbox items (other files: restores their pre-import backups)

Placement: Notes (open) → @todo.md Inbox, with notes and child tasks as details. Completed Notes →
~/Dropbox/notes/archive/google-tasks.md, by completion date (searchable in the app). Habits → ~/Dropbox/notes/habits.md.
Travel → a reusable "## Travel" checklist in ~/Dropbox/notes/todo-checklists.md. Empty lists are reported, not created.
Account: GOOGLE_WORKSPACE_CLI_CONFIG_DIR=~/.config/gws-root.node@gmail.com (personal).
"""
import datetime as dt
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent))
import todo as cli  # noqa: E402

HOME = Path.home()
# Overridable so the whole flow can be rehearsed on copies before touching the real notes.
NOTES = Path(os.environ.get('TODO_NOTES', HOME / 'Dropbox/notes'))
DATA = Path(os.environ.get('TODO_IMPORT_DIR', HOME / '.local/share/ai-chat-viewer/todo/imports'))
LEDGER = DATA / 'google-tasks.jsonl'
ARCHIVE = NOTES / 'archive/google-tasks.md'
HABITS = NOTES / 'habits.md'
CHECKLISTS = NOTES / 'todo-checklists.md'
MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
KNOWN = {'kind', 'id', 'etag', 'title', 'updated', 'selfLink', 'parent', 'position', 'notes', 'status', 'due',
         'completed', 'deleted', 'hidden', 'links', 'webViewLink'}


def gws(*args):
    env = {**os.environ, 'GOOGLE_WORKSPACE_CLI_CONFIG_DIR': str(HOME / '.config/gws-root.node@gmail.com')}
    env.pop('GOOGLE_WORKSPACE_CLI_TOKEN', None)
    env.pop('GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE', None)
    out = subprocess.run(['gws', *args], capture_output=True, text=True, env=env, timeout=120)
    if out.returncode:
        cli.fail('gws failed: ' + out.stderr[-500:])
    # One JSON document, or one per page (NDJSON) with --page-all.
    decoder, text, docs, i = json.JSONDecoder(), out.stdout, [], 0
    while (i := text.find('{', i)) >= 0:
        doc, i = decoder.raw_decode(text, i)
        docs.append(doc)
    return docs


def fetch():
    lists = gws('tasks', 'tasklists', 'list')[0]['items']
    snapshot = {'fetched': dt.datetime.now().astimezone().isoformat(timespec='seconds'), 'lists': []}
    for tl in lists:
        pages = gws('tasks', 'tasks', 'list', '--params', json.dumps(
            {'tasklist': tl['id'], 'showCompleted': True, 'showHidden': True, 'showDeleted': False, 'maxResults': 100}),
            '--page-all', '--page-limit', '50')
        items = [t for page in pages for t in page.get('items', [])]
        snapshot['lists'].append({'id': tl['id'], 'title': tl['title'], 'updated': tl.get('updated'), 'tasks': items})
    DATA.mkdir(parents=True, exist_ok=True)
    path = DATA / f"google-tasks-{dt.datetime.now():%Y%m%d-%H%M%S}.json"
    path.write_text(json.dumps(snapshot, ensure_ascii=False, indent=1), encoding='utf-8')
    return path


def latest_snapshot():
    snaps = sorted(DATA.glob('google-tasks-*.json'))
    if not snaps:
        cli.fail('no snapshot: run gtasks.py fetch')
    return snaps[-1]


def fmt(iso):
    d = dt.date.fromisoformat(iso[:10])
    return f'{d.day:02d} {MONTHS[d.month - 1]} {d.year}'


def tree(tasks):
    by_parent = {}
    for t in sorted(tasks, key=lambda t: t.get('position', '')):
        by_parent.setdefault(t.get('parent'), []).append(t)
    return by_parent


def details(task, kids, depth=0):
    """Notes and links as detail lines; children as nested checkboxes with their own notes."""
    lines = []
    pad = '  ' * depth
    for note_line in (task.get('notes') or '').split('\n'):
        if note_line.strip():
            note_line = note_line.strip()
            lines.append(pad + (note_line if note_line.startswith(('- ', '* ')) else '- ' + note_line))
    for link in task.get('links') or []:
        lines.append(f"{pad}- {link.get('description') or ''} {link['link']}".replace('  ', ' ').rstrip())
    for kid in kids.get(task['id'], []):
        box = 'x' if kid['status'] == 'completed' else ' '
        lines.append(f"{pad}- [{box}] {kid['title'].strip()}")
        lines.extend(details(kid, kids, depth + 1))
    return lines


def plan(snapshot):
    out = {'inbox': [], 'archive': {}, 'habits': [], 'checklists': {}, 'unsupported': [], 'counts': {}, 'skipped_empty': []}
    for tl in snapshot['lists']:
        tasks = tl['tasks']
        title = tl['title']
        kids = tree(tasks)
        top = kids.get(None, [])
        nested = sum(1 for t in tasks if t.get('parent'))
        out['counts'][title] = {'tasks': len(tasks), 'open': sum(t['status'] == 'needsAction' for t in tasks),
                                'completed': sum(t['status'] == 'completed' for t in tasks), 'nested': nested,
                                'with_notes': sum(bool(t.get('notes')) for t in tasks), 'with_due': sum(bool(t.get('due')) for t in tasks)}
        for t in tasks:
            extra = set(t) - KNOWN
            if extra:
                out['unsupported'].append({'list': title, 'task': t['title'], 'fields': sorted(extra)})
        if not tasks:
            out['skipped_empty'].append(title)
            continue
        ids = {t['id'] for t in tasks}
        # A child whose parent is missing or closed while it is open stands on its own.
        orphans = [t for t in tasks if t.get('parent') and (t['parent'] not in ids or
                   (t['status'] == 'needsAction' and next(p for p in tasks if p['id'] == t['parent'])['status'] == 'completed'))]
        if title == 'Habits':
            for t in top:
                due = t.get('due')
                weekday = dt.date.fromisoformat(due[:10]).strftime('%a') if due else None
                rule = f'Weekly on {weekday}' if 'week' in t['title'].lower() and weekday else 'Daily'
                out['habits'].append({'name': t['title'].strip(), 'rule': rule, 'google_id': t['id'], 'due': due,
                                      'status': t['status'], 'note': 'Google does not expose recurrence; rule inferred from title and due date'})
            continue
        if title == 'Travel':
            out['checklists']['Travel'] = [{'google_id': t['id'], 'text': t['title'].strip(), 'done': t['status'] == 'completed',
                                            'lines': details(t, kids)} for t in top]
            continue
        for t in top + orphans:
            body = details(t, kids)
            if t in orphans:
                parent = next((p for p in tasks if p['id'] == t['parent']), None)
                if parent:
                    body.append(f"- Under: {parent['title'].strip()}")
            entry = {'google_id': t['id'], 'list': title, 'title': t['title'].strip(), 'body': body,
                     'completed': t.get('completed'), 'updated': t.get('updated')}
            if t['status'] == 'completed':
                out['archive'].setdefault(fmt(t.get('completed') or t['updated']), []).append(entry)
            else:
                out['inbox'].append(entry)
    return out


def item_text(entry):
    lines = [entry['title'] or '(untitled)'] + entry['body']
    return '\n'.join(lines)


def ledger():
    try:
        return [json.loads(line) for line in LEDGER.read_text(encoding='utf-8').splitlines() if line.strip()]
    except OSError:
        return []


def write_new(path, text, batch):
    """Create or extend a human-edited file, keeping a pre-import copy for rollback."""
    if path.exists():
        backup = DATA / f'{batch}-{path.name}.bak'
        shutil.copyfile(path, backup)
        current = path.read_text(encoding='utf-8')
        if text.strip() in current:
            return 'unchanged'
        path.write_text(current.rstrip('\n') + '\n\n' + text, encoding='utf-8')
        return 'extended'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8')
    return 'created'


def do_import(snapshot_path):
    snapshot = json.loads(Path(snapshot_path).read_text(encoding='utf-8'))
    p = plan(snapshot)
    done = {row['google_id'] for row in ledger()}
    batch = f"gt-{dt.datetime.now():%Y%m%d-%H%M%S}"
    rows, report = [], {'batch': batch, 'inbox_added': 0, 'inbox_skipped_existing': 0}
    # Newest-first insertion at the top of Inbox: add in reverse so Google's order is kept.
    ops = []
    for entry in reversed(p['inbox']):
        if entry['google_id'] in done:
            report['inbox_skipped_existing'] += 1
            continue
        tid = hashlib.sha1(entry['google_id'].encode()).hexdigest()[:8]
        tid = ''.join(c if c in 'abcdefghijklmnopqrstuvwxyz0123456789' else 'x' for c in tid)
        ops.append({'id': 'gt-' + entry['google_id'][:60], 'type': 'add',
                    'new': {'id': tid, 'text': item_text(entry), 'section': 'inbox'}})
        rows.append({'google_id': entry['google_id'], 'list': entry['list'], 'todo_id': tid, 'title': entry['title'],
                     'status': 'open', 'batch': batch, 'target': 'inbox'})
    for i in range(0, len(ops), 40):
        result = cli.call('POST', 'ops', {'ops': ops[i:i + 40]}, agent='importer')
        bad = [r for r in result['results'] if r['status'] not in ('applied', 'noop')]
        if bad:
            cli.fail('import stopped: ' + json.dumps(bad[:3]), batch=batch, applied=i)
        report['inbox_added'] += len(ops[i:i + 40])
    # Completed history: the archive file, newest date first, in @todo.md's own format.
    archived = [e for day in p['archive'].values() for e in day if e['google_id'] not in done]
    if archived:
        by_day = {}
        for e in archived:
            by_day.setdefault(fmt(e['completed'] or e['updated']), []).append(e)
        out = ['# Google Tasks archive', '', f'Imported {fmt(dt.date.today().isoformat())} from Google Tasks (Notes, completed).', '']
        for day in sorted(by_day, key=lambda d: dt.datetime.strptime(d, '%d %b %Y'), reverse=True):
            out.append(f'- {day}')
            for e in by_day[day]:
                out.append(f"  - [x] {e['title']}")
                out.extend('    ' + line if line else '' for line in e['body'])
                rows.append({'google_id': e['google_id'], 'list': e['list'], 'title': e['title'], 'status': 'completed',
                             'batch': batch, 'target': 'archive'})
        report['archive'] = write_new(ARCHIVE, '\n'.join(out) + '\n', batch)
    habits = [h for h in p['habits'] if h['google_id'] not in done]
    if habits:
        text = '# Habits\n\nOne line per habit: name, then how often (Daily, Weekly on Sat, Every 3 days). Ticks live in the app.\n\n' if not HABITS.exists() else ''
        text += '\n'.join(f"- {h['name']}. {h['rule']}." for h in habits) + '\n'
        report['habits'] = write_new(HABITS, text, batch)
        rows += [{'google_id': h['google_id'], 'list': 'Habits', 'title': h['name'], 'status': h['status'], 'batch': batch,
                  'target': 'habits'} for h in habits]
    for name, entries in p['checklists'].items():
        entries = [e for e in entries if e['google_id'] not in done]
        if not entries:
            continue
        text = '# Checklists\n\nReusable lists. Reset unchecks every item and keeps the list.\n\n' if not CHECKLISTS.exists() else ''
        text += f'## {name}\n\n' + '\n'.join(
            f"- [{'x' if e['done'] else ' '}] {e['text']}" + ''.join('\n  ' + line for line in e['lines']) for e in entries) + '\n'
        report['checklists'] = write_new(CHECKLISTS, text, batch)
        rows += [{'google_id': e['google_id'], 'list': name, 'title': e['text'], 'status': 'checklist', 'batch': batch,
                  'target': 'checklists'} for e in entries]
    LEDGER.parent.mkdir(parents=True, exist_ok=True)
    with LEDGER.open('a', encoding='utf-8') as f:
        for row in rows:
            f.write(json.dumps({**row, 'snapshot': Path(snapshot_path).name}, ensure_ascii=False) + '\n')
    report['ledger_rows'] = len(rows)
    report['reconcile'] = reconcile(snapshot_path)
    return report


def reconcile(snapshot_path=None):
    snapshot = json.loads(Path(snapshot_path or latest_snapshot()).read_text(encoding='utf-8'))
    p = plan(snapshot)
    rows = ledger()
    state = cli.call('GET', 'state', agent='importer')
    ids = {i.get('id') for i in state['items']}
    inbox_rows = [r for r in rows if r['target'] == 'inbox']
    present = [r for r in inbox_rows if r['todo_id'] in ids]
    archive_text = ARCHIVE.read_text(encoding='utf-8') if ARCHIVE.exists() else ''
    return {
        'google': p['counts'],
        'planned': {'inbox': len(p['inbox']), 'archive': sum(len(v) for v in p['archive'].values()),
                    'habits': len(p['habits']), 'checklist_items': sum(len(v) for v in p['checklists'].values())},
        'imported': {'inbox_in_ledger': len(inbox_rows), 'inbox_present_in_todo': len(present),
                     'archive_in_ledger': sum(r['target'] == 'archive' for r in rows),
                     'archive_lines': archive_text.count('\n  - [x] '),
                     'habits': sum(r['target'] == 'habits' for r in rows),
                     'checklist_items': sum(r['target'] == 'checklists' for r in rows)},
        'missing_from_todo': [r['title'] for r in inbox_rows if r['todo_id'] not in ids][:20],
        'unsupported': p['unsupported'], 'empty_lists': p['skipped_empty'],
    }


def rollback(batch):
    rows = [r for r in ledger() if r['batch'] == batch]
    if not rows:
        cli.fail(f'no batch {batch}')
    ops = [{'id': f"rb-{batch}-{r['todo_id']}", 'type': 'delete', 'task': {'id': r['todo_id']}}
           for r in rows if r['target'] == 'inbox']
    results = []
    for i in range(0, len(ops), 40):
        results += cli.call('POST', 'ops', {'ops': ops[i:i + 40]}, agent='importer')['results']
    restored = []
    for path in (ARCHIVE, HABITS, CHECKLISTS):
        backup = DATA / f'{batch}-{path.name}.bak'
        if backup.exists():
            shutil.copyfile(backup, path)
            restored.append(str(path))
        elif any(r['target'] == t for r in rows for t in [{ARCHIVE: 'archive', HABITS: 'habits', CHECKLISTS: 'checklists'}[path]]) and path.exists():
            path.rename(path.with_suffix(f'.rolled-back-{batch}.md'))
            restored.append(f'{path} (created by this batch; moved aside)')
    kept = [r for r in ledger() if r['batch'] != batch]
    LEDGER.write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in kept), encoding='utf-8')
    return {'batch': batch, 'deleted': sum(r['status'] in ('applied', 'noop') for r in results), 'files': restored}


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'preview'
    if cmd == 'fetch':
        out = {'snapshot': str(fetch())}
    elif cmd == 'preview':
        snap = sys.argv[2] if len(sys.argv) > 2 else latest_snapshot()
        p = plan(json.loads(Path(snap).read_text(encoding='utf-8')))
        out = {'snapshot': str(snap), 'counts': p['counts'], 'inbox': len(p['inbox']),
               'archive': sum(len(v) for v in p['archive'].values()), 'habits': p['habits'],
               'checklists': {k: len(v) for k, v in p['checklists'].items()}, 'unsupported': p['unsupported'],
               'empty_lists': p['skipped_empty'], 'already_imported': len(ledger()),
               'sample_inbox': [item_text(e) for e in p['inbox'][:3]]}
    elif cmd == 'import':
        out = do_import(sys.argv[2])
    elif cmd == 'reconcile':
        out = reconcile()
    elif cmd == 'rollback':
        out = rollback(sys.argv[2])
    else:
        cli.fail(__doc__)
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
