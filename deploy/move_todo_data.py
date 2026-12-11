# /// script
# requires-python = ">=3.12"
# ///
"""Move TODO's journal, snapshots and agent results between Dropbox and Plutonium's local data folder.

`forward` (Install) moves ~/Dropbox/Apps/todo to ~/.local/share/ai-chat-viewer/todo; `back` (Rollback to a release
that still uses Dropbox) reverses it. Both rewrite agent-result links in the notes so they keep opening.
Run only while the server is stopped. It does nothing when there is nothing to move."""
import os
import shutil
import sys
from pathlib import Path

home = Path.home()
DROPBOX, LOCAL = home / 'Dropbox/Apps/todo', home / '.local/share/ai-chat-viewer/todo'
NOTES = [home / 'Dropbox/notes/@todo.md', home / 'Dropbox/notes/archive/todo-archive.md']
LINK = {DROPBOX: b'/~/Dropbox/Apps/todo/results/', LOCAL: b'/~/.local/share/ai-chat-viewer/todo/results/'}

source, target = (DROPBOX, LOCAL) if sys.argv[1:] == ['forward'] else (LOCAL, DROPBOX) if sys.argv[1:] == ['back'] else (None, None)
if not source:
    raise SystemExit('usage: move_todo_data.py forward|back')
if not source.exists():
    print(f'TODO data: nothing at {source}')
    raise SystemExit
if target.exists() and any(target.iterdir()):
    raise SystemExit(f'TODO data is in both {source} and {target}. Merge them by hand.')
if target.exists():
    target.rmdir()
target.parent.mkdir(parents=True, exist_ok=True)
shutil.move(source, target)
print(f'TODO data moved to {target}')
for note in NOTES:
    raw = note.read_bytes() if note.exists() else b''
    if LINK[source] in raw:
        temp = note.with_name(note.name + '.move-tmp')
        temp.write_bytes(raw.replace(LINK[source], LINK[target]))
        os.replace(temp, note)
        print(f'{raw.count(LINK[source])} result links updated in {note.name}')
