# /// script
# requires-python = ">=3.12"
# ///
"""Make a consistent Chats SQLite backup while the server can still write."""
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

source = Path(sys.argv[1]).expanduser().resolve()
target = Path(sys.argv[2])
if target.exists():
    raise SystemExit(f'Backup already exists: {target}')
with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as original:
    with closing(sqlite3.connect(target)) as backup:
        original.backup(backup)
        if backup.execute('PRAGMA integrity_check').fetchone() != ('ok',):
            raise SystemExit('Backup failed integrity_check')
