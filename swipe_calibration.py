#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12"
# ///
"""How well Swipe's hidden AI predictions match my first vote. Prints JSON for agents (Decision Queue).

Mirrors swipe/model.js: undone events are ignored, and each card is scored on its earliest vote, using the
prediction in that vote's snapshot. Later changes of mind and skips are not scored.

    uv run swipe_calibration.py [--root ~/Dropbox/Apps/swipe] [--misses 15]
"""
import argparse
import datetime as dt
import json
from collections import defaultdict
from pathlib import Path


def events(root: Path) -> list[dict]:
    rows = [json.loads(line) for path in sorted(root.glob('decisions-*.jsonl'))
            for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]
    rows.sort(key=lambda row: row['seq'])
    undone = {row['target'] for row in rows if row['op'] == 'undo' and not row.get('orphaned')}
    return [row for row in rows if row['op'] != 'undo' and row['id'] not in undone]


def purpose(tags: list[str]) -> str:
    """The card's one purpose tag, e.g. `unblock: x` -> `unblock`. todo: and deferred: tags only link cards."""
    return next((tag.split(':')[0].strip() for tag in tags if not tag.startswith(('todo:', 'deferred:'))), '')


def scores(rows: list[dict]) -> list[dict]:
    """One score per card whose first vote had a prediction."""
    cards = defaultdict(list)
    for row in rows:
        snap = row['snapshot']
        cards[(snap['id'], snap['question'], snap['a'], snap['b'])].append(row)
    result = []
    for history in cards.values():
        history.sort(key=lambda row: dt.datetime.fromisoformat(row['time']))
        first = next((row for row in history if row['op'] == 'vote'), None)
        guess = first and first['snapshot'].get('prediction')
        if not guess:
            continue
        snap = first['snapshot']
        comments = [row['comment'] for row in history if row['op'] == 'comment']
        text = lambda option: 'Equal' if option == 'equal' else snap[option]
        result.append({'card': snap['id'], 'time': first['time'], 'category': snap.get('category', ''),
                       'purpose': purpose(snap.get('tags', [])), 'question': snap['question'],
                       'predicted': text(guess['option']), 'chose': text(first['option']),
                       'confidence': guess['confidence'], 'hit': guess['option'] == first['option'],
                       'reason': guess['reason'], 'comment': comments[-1] if comments else ''})
    return result


def summary(rows: list[dict]) -> dict:
    hits = sum(row['hit'] for row in rows)
    return {'count': len(rows), 'hits': hits, 'accuracy': round(hits / len(rows), 3) if rows else None,
            'expected': round(sum(row['confidence'] for row in rows), 2)}


def grouped(rows: list[dict], key) -> list[dict]:
    groups = defaultdict(list)
    for row in rows:
        groups[key(row)].append(row)
    return sorted(({'group': name, **summary(items)} for name, items in groups.items()), key=lambda g: -g['count'])


def report(root: Path, misses: int) -> dict:
    rows = scores(events(root))
    bucket = lambda row: f"{min(int(row['confidence'] * 10), 9) * 10}%+"
    return {
        **summary(rows),
        # Mean squared gap between confidence and outcome: 0 is perfect, 0.25 is a coin flip at 50%.
        'brier': round(sum((row['confidence'] - row['hit']) ** 2 for row in rows) / len(rows), 3) if rows else None,
        'by_confidence': sorted(grouped(rows, bucket), key=lambda g: g['group']),
        'by_category': grouped(rows, lambda row: row['category']),
        'by_purpose': grouped(rows, lambda row: row['purpose']),
        'recent_misses': sorted((row for row in rows if not row['hit']), key=lambda row: dt.datetime.fromisoformat(row['time']), reverse=True)[:misses],
    }


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--root', type=Path, default=Path.home() / 'Dropbox' / 'Apps' / 'swipe')
    parser.add_argument('--misses', type=int, default=15, help='most recent misses to list')
    args = parser.parse_args()
    print(json.dumps(report(args.root.expanduser(), args.misses), ensure_ascii=False, indent=1))
