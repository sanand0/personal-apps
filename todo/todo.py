#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# ///
"""Agent CLI for TODO (~/Dropbox/notes/@todo.md via Plutonium). JSON on stdout; errors as JSON on stderr, exit 1.

  todo.py ready [--agent Codex]                 accepted, unclaimed Queue tasks tagged for an agent, most urgent first
  todo.py list [--section queue|inbox|suggested|done] [--open]
  todo.py show TASK                             one task (ID, or fp:FINGERPRINT) and its history
  todo.py search WORDS...                       current file and archive
  todo.py claim TASK --agent Codex              45-minute lease; fails if someone else holds it
  todo.py report RUN --status done|partial|review|blocked|failed|running --summary TEXT
                [--evidence TEXT ...] [--artifact PATH ...] [--remaining TEXT ...] [--verified] [--result FILE] [--branch B]
  todo.py suggest TEXT [--evidence TEXT] [--source NAME] [--priority 0-3] [--kind new|edit|close|skip|merge --target TASK]
  todo.py add TEXT [--inbox] [--parent TASK]    agents add to Suggested (default) or Inbox, never straight to Queue
  todo.py note TASK TEXT                        append a detail line to a task
  todo.py card TASK --question Q --a A --b B [--context C] [--delegate-on-a Codex]
  todo.py handoff TASK --agent ChatGPT --prompt-file FILE
  todo.py stats                                 suggestion outcomes for pending-actions
  todo.py usage [--days 14]                     UI usage events and journal rows, for todo/usage-review.md

Environment: TODO_URL (default https://plutonium.tail87dc61.ts.net:8443), TODO_AGENT (default: --agent or "cli").
Completion needs --verified and evidence; tasks that imply sending, publishing, paying, merging, deploying, deleting
or changing marks are left for review. See todo/AGENTS.md.
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

URL = os.environ.get('TODO_URL', 'https://plutonium.tail87dc61.ts.net:8443').rstrip('/')


def call(method, path, body=None, agent='cli'):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(URL + '/todo/api/agent/' + path, data=data, method=method,
                                 headers={'X-Todo-Agent': agent, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read())
        except ValueError:
            detail = {'error': e.reason}
        fail(detail.get('error', str(e)), status=e.code, conflict=detail.get('conflict', False))
    except urllib.error.URLError as e:
        fail(f'cannot reach {URL}: {e.reason}', status=0)


def fail(message, **extra):
    print(json.dumps({'error': message, **extra}), file=sys.stderr)
    sys.exit(1)


def ref(task):
    if task.startswith('fp:'):
        parts = task[3:].rsplit(':', 1)
        return {'parent': parts[0], 'fp': parts[1]} if len(parts) == 2 else {'fp': parts[0]}
    return {'id': task}


def find(task, agent):
    state = call('GET', 'state', agent=agent)
    for item in state['items']:
        if item.get('id') == task or item.get('key') == task or ('fp:' + item['fp']) == task:
            return item, state
    fail(f'no task {task}')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--agent', default=os.environ.get('TODO_AGENT', 'cli'))
    sub = p.add_subparsers(dest='cmd', required=True)
    s = sub.add_parser('ready'); s.add_argument('--for', dest='for_agent')
    s = sub.add_parser('list'); s.add_argument('--section'); s.add_argument('--open', action='store_true')
    s = sub.add_parser('show'); s.add_argument('task')
    s = sub.add_parser('search'); s.add_argument('words', nargs='+')
    s = sub.add_parser('claim'); s.add_argument('task')
    s = sub.add_parser('report'); s.add_argument('run'); s.add_argument('--status', required=True)
    s.add_argument('--summary', default=''); s.add_argument('--evidence', action='append', default=[])
    s.add_argument('--artifact', action='append', default=[]); s.add_argument('--remaining', action='append', default=[])
    s.add_argument('--verified', action='store_true'); s.add_argument('--result'); s.add_argument('--branch')
    s = sub.add_parser('suggest'); s.add_argument('text'); s.add_argument('--evidence', default='')
    s.add_argument('--source', default=''); s.add_argument('--priority', type=int, default=2)
    s.add_argument('--kind', default='new'); s.add_argument('--target'); s.add_argument('--op')
    s = sub.add_parser('add'); s.add_argument('text'); s.add_argument('--inbox', action='store_true')
    s.add_argument('--parent'); s.add_argument('--op')
    s = sub.add_parser('note'); s.add_argument('task'); s.add_argument('text')
    s = sub.add_parser('card'); s.add_argument('task'); s.add_argument('--question', required=True)
    s.add_argument('--a', required=True); s.add_argument('--b', required=True); s.add_argument('--context', default='')
    s.add_argument('--kind', default='decide'); s.add_argument('--delegate-on-a')
    s = sub.add_parser('handoff'); s.add_argument('task'); s.add_argument('--prompt-file', required=True)
    sub.add_parser('stats')
    s = sub.add_parser('usage'); s.add_argument('--days', type=int, default=14)
    a = p.parse_args()
    agent = a.agent
    if a.cmd == 'ready':
        out = call('GET', 'ready' + (f'?agent={a.for_agent}' if a.for_agent else ''), agent=agent)
    elif a.cmd == 'list':
        items = call('GET', 'state', agent=agent)['items']
        if a.section:
            items = [i for i in items if i['section'] == a.section]
        if a.open:
            items = [i for i in items if i['state'] in (' ', '>', '.') and 'skip' not in i and not i.get('expired')]
        out = {'items': items}
    elif a.cmd == 'show':
        item, _ = find(a.task, agent)
        out = {'task': item, 'history': call('GET', f"history?task={item.get('id') or ''}", agent=agent)['history']}
    elif a.cmd == 'search':
        out = call('GET', 'search?q=' + urllib.request.quote(' '.join(a.words)), agent=agent)
    elif a.cmd == 'claim':
        out = call('POST', 'claim', {'task': ref(a.task), 'agent': agent}, agent=agent)
    elif a.cmd == 'report':
        body = {'run': a.run, 'status': a.status, 'summary': a.summary, 'evidence': a.evidence,
                'artifacts': a.artifact, 'remaining': a.remaining, 'verification': {'passed': a.verified}}
        if a.branch:
            body['branch'] = a.branch
        if a.result:
            body['result'] = Path(a.result).read_text(encoding='utf-8')
        out = call('POST', 'report', body, agent=agent)
    elif a.cmd == 'suggest':
        body = {'text': a.text, 'evidence': a.evidence, 'source': a.source or agent, 'priority': a.priority, 'kind': a.kind}
        if a.target:
            body['target'] = ref(a.target)
        if a.op:
            body['op'] = a.op
        out = call('POST', 'suggest', body, agent=agent)
    elif a.cmd == 'add':
        new = {'text': a.text, 'section': 'inbox' if a.inbox else 'suggested'}
        if a.parent:
            new['parent'] = ref(a.parent)
        op = {'id': a.op or f'cli-{os.urandom(6).hex()}', 'type': 'add', 'new': new}
        out = call('POST', 'ops', {'ops': [op]}, agent=agent)
    elif a.cmd == 'note':
        item, _ = find(a.task, agent)
        pad = ' ' * (item['indent'] + 2)
        body = '\n'.join(line[len(pad):] if line.startswith(pad) else line.strip() for line in item['body'].splitlines())
        base = item['text'] + ('\n' + body if body.strip() else '')
        op = {'id': f'note-{os.urandom(6).hex()}', 'type': 'edit', 'task': ref(item.get('id') or 'fp:' + item['fp']),
              'base_text': base, 'text': base + '\n- ' + a.text}
        out = call('POST', 'ops', {'ops': [op]}, agent=agent)
    elif a.cmd == 'card':
        body = {'task': ref(a.task), 'question': a.question, 'a': a.a, 'b': a.b, 'context': a.context, 'kind': a.kind}
        if a.delegate_on_a:
            body['on_a'] = {'delegate': a.delegate_on_a}
        out = call('POST', 'card', body, agent=agent)
    elif a.cmd == 'handoff':
        out = call('POST', 'handoff', {'task': ref(a.task), 'agent': agent,
                                       'prompt': Path(a.prompt_file).read_text(encoding='utf-8')}, agent=agent)
    elif a.cmd == 'usage':
        out = call('GET', f'usage?days={a.days}', agent=agent)
    else:
        out = call('GET', 'stats', agent=agent)
    print(json.dumps(out, ensure_ascii=False, indent=1))


if __name__ == '__main__':
    main()
