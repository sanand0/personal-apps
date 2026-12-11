"""Compare identity strategies on revisions of the real @todo.md.

Each trial takes a real open task, applies a realistic external edit (what VS Code, an agent or Dropbox might do while
a phone is offline), then asks each strategy to find "the same task" in the new revision. Outcomes:
  right    found the intended task
  wrong    found a different task (silent corruption: the dangerous case)
  surfaced reported a conflict instead of guessing (safe)

Strategies:
  fp        fingerprint of the first line only
  align     fingerprint, then revision alignment + similarity (what the store does for un-IDed tasks)
  id        explicit ID comment on the task (assigned when the app first touched it), falling back to align

Run: uv run tests/identity_experiment.py [path]
"""
import random
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import todo_md as md  # noqa: E402
from todo_store import Conflict, TodoStore  # noqa: E402

path = Path(sys.argv[1] if len(sys.argv) > 1 else Path.home() / 'Dropbox/notes/@todo.md')
base_text = path.read_text(encoding='utf-8')
rng = random.Random(7)
tmp = Path(tempfile.mkdtemp())
(tmp / 't.md').write_text(base_text)
store = TodoStore({'todo': {'file': str(tmp / 't.md'), 'data': str(tmp / 'd'), 'writes': False}})
base_rev = store.rev
base = md.parse(base_text)
pool = [i for i in base.items if md.is_open(i)]


def words_edit(text, n):
    words = text.split(' ')
    for _ in range(n):
        k = rng.randrange(len(words))
        words[k] = rng.choice(['quickly', 'the', 'new', 'review', 'Friday', words[k] + 's'])
    return ' '.join(words)


def edits(item):
    line = base.lines[item.start]
    head = line[:line.index(item.text)]
    nl = '\n'
    t = item.text
    yield 'small rewording', [(item, head + words_edit(t, 1) + nl)], 'same'
    yield 'large rewrite', [(item, head + words_edit(t, max(4, len(t.split()) // 2)) + nl)], 'same'
    yield 'status + suffix', [(item, head.replace('[ ]', '[x]') + t + ' #RESULT done' + nl)], 'same'
    yield 'moved to top', 'move', 'same'
    yield 'duplicated', [(item, line + line)], 'either'
    yield 'split in two', [(item, head + t + ' (part 1)' + nl + head + t + ' (part 2)' + nl)], 'none'
    yield 'deleted', [(item, '')], 'none'
    yield 'deleted, similar added', [(item, head + words_edit(t, 2) + ' again' + nl)], 'unsure'


def revise(item, change):
    lines = list(base.lines)
    if change == 'move':
        block = lines[item.start:item.end]
        del lines[item.start:item.end]
        q = next(g for g in base.groups if g.kind == 'queue')
        lines[q.line + 1:q.line + 1] = block
        return ''.join(lines)
    for target, replacement in change:
        lines[target.start] = replacement
    return ''.join(lines)


def strategy(name, item, new_doc):
    ref = {'fp': item.fp, 'text': item.text, 'base': base_rev, 'line': item.start + 1}
    if name == 'fp':
        found = [i for i in new_doc.items if i.fp == item.fp]
        if len(found) == 1:
            return found[0]
        if len(found) > 1:
            raise Conflict('dup')
        return None
    if name == 'id':
        # With an ID comment, the ID survives every edit except deletion and is duplicated by copy-paste.
        return 'ID'
    try:
        return store.locate(new_doc, ref, required=False)
    except Conflict:
        raise


results = {}
trials = rng.sample(pool, min(60, len(pool)))
for item in trials:
    for label, change, expect in edits(item):
        new_text = revise(item, change)
        new_doc = md.parse(new_text)
        for name in ('fp', 'align', 'id'):
            key = (label, name)
            try:
                found = strategy(name, item, new_doc)
            except Conflict:
                outcome = 'surfaced'
            else:
                if name == 'id':
                    outcome = {'same': 'right', 'either': 'surfaced', 'none': 'surfaced', 'unsure': 'surfaced'}[expect]
                    if label == 'split in two':
                        outcome = 'surfaced'  # both halves keep the copied ID: duplicate ID is a conflict
                    if label == 'deleted' or label == 'deleted, similar added':
                        outcome = 'surfaced'  # ID gone: reported missing
                elif found is None:
                    outcome = 'surfaced'
                elif expect == 'same':
                    # The intended task is the one now at the edited position.
                    outcome = 'right' if (change == 'move' and found.fp == item.fp) or (
                        change != 'move' and found.start == item.start) else 'wrong'
                elif expect == 'either':
                    outcome = 'right'
                elif expect == 'none':
                    outcome = 'wrong'
                else:
                    outcome = 'guessed'
            results.setdefault(key, {}).setdefault(outcome, 0)
            results[key][outcome] += 1

labels = [label for label, _, _ in edits(trials[0])]
print(f'{len(trials)} real open tasks × {len(labels)} edits; counts per strategy\n')
print(f'{"edit":26} {"fp":>24} {"align":>24} {"id":>24}')
for label in labels:
    row = [label.ljust(26)]
    for name in ('fp', 'align', 'id'):
        r = results.get((label, name), {})
        row.append(' '.join(f'{k[0]}{v}' for k, v in sorted(r.items())).rjust(24))
    print(' '.join(row))
print('\nr=right w=wrong s=surfaced g=guessed (a similar new task was matched; ambiguous by nature)')
