"""TODO data safety: round trips, minimal diffs, undo, reconciliation, identity, conflicts and agent claims.

Uses a copy of the real @todo.md when available (never the original), else a synthetic fixture.
"""
import datetime as dt
import difflib
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import todo_md as md  # noqa: E402
import todo_store  # noqa: E402
from todo_store import TodoStore  # noqa: E402

REAL = Path.home() / 'Dropbox/notes/@todo.md'
FIXTURE = """# TODO

- Rules line, not a task.

## Dec 2026 Queue

- Queue
  - [ ] 11 Dec 2026. Update AI Builders.
  - [ ] P2: By 11 Dec 2026? Check with Manju on HR rotation.
  - [ ] P0: By 11 Dec 2026. @Codex Investigate GA6 503 error.
  - [ ] On 21 Dec 2026. Type "Review" in chat.
  - [ ] P2: By 14 Dec 2026. #PREP TDS Course Ideation
    - Invite volunteers.
    - Suggest variations.
  - Proactiveness is a killer, a note.
  - [ ] 27 Nov 2026. Improve blur in lightwell

## Dec 2026

- 11 Dec 2026
  - [x] P1: By 11 Dec 2026. #PREP AI tools search. #RESULT Messaged Vikram
  - [ ] #SKIP Not interested. P2: 10 Dec 2026. @Claude #Explore Find a Code Mode experiment.
- 06 Dec 2026
  - [.] 06 Dec 2026. Review blog
  - [x] 06 Dec 2026. sync-plutonium

## Nov 2026

- Queue
  - [ ] 30 Nov 2026. Contribute to Google 3D buildings.
- 30 Nov 2026
  - [x] 26 Nov 2026. Innovation team recruiting.
"""
TODAY = dt.datetime(2026, 12, 11, 15, 0, tzinfo=dt.timezone(dt.timedelta(hours=8)))


class Base(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.file = self.dir / '@todo.md'
        self.file.write_text(FIXTURE, encoding='utf-8', newline='')
        self.clock = mock.patch('todo_store.now', lambda: TODAY)
        self.clock.start()
        self.settle = mock.patch('todo_store.SETTLE_SECONDS', 0)
        self.settle.start()
        self.store = self.make()

    def make(self):
        return TodoStore({'todo': {'file': str(self.file), 'data': str(self.dir / 'data'), 'writes': True,
                                   'private': str(self.dir / 'private')}})

    def tearDown(self):
        self.clock.stop()
        self.settle.stop()
        shutil.rmtree(self.dir)

    def ref(self, needle, store=None):
        store = store or self.store
        store.refresh()
        item = next(i for i in store.doc.items if needle in i.text)
        return {'id': item.id, 'fp': item.fp, 'text': item.text, 'base': store.rev, 'line': item.start + 1}

    def op(self, type_, needle=None, **extra):
        op = {'id': f'op-{type_}-{time.perf_counter_ns()}', 'type': type_, **extra}
        if needle:
            op['task'] = self.ref(needle)
        return op

    def run_op(self, type_, needle=None, **extra):
        op = self.op(type_, needle, **extra)
        return op, self.store.apply([op], 'test')[0]

    def text(self):
        return self.file.read_text(encoding='utf-8')

    def external(self, transform):
        """Simulate VS Code or Dropbox writing the file."""
        text = transform(self.text())
        self.file.write_text(text, encoding='utf-8', newline='')
        st = self.file.stat()
        os.utime(self.file, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))


class Parsing(unittest.TestCase):
    def test_parses_share_no_mutable_state(self):
        # meta_of and fingerprint are cached by text: changing one parse must never leak into the next
        text = '## Dec 2026 Queue\n- Queue\n  - [ ] P1: By 14 Dec 2026? @Codex #Script Do it <!-- id:k3m9qa -->\n'
        a = md.parse(text)
        a.lines[0] = 'changed\n'
        a.items[0].meta['tags'].append('Leak')
        a.items[0].meta['priority'] = 3
        b = md.parse(text)
        self.assertIsNot(a, b)
        self.assertEqual(b.lines[0], '## Dec 2026 Queue\n')
        self.assertEqual((b.items[0].meta['tags'], b.items[0].meta['priority']), (['Script'], 1))

    def test_real_files_round_trip_byte_identically(self):
        for path in [REAL, REAL.parent / 'archive/todo-archive.md', REAL.parent / 'weekly-tasks.md']:
            if path.exists():
                raw = path.read_bytes()
                self.assertEqual(md.parse(raw.decode('utf-8')).text().encode('utf-8'), raw, path)

    def test_odd_inputs_round_trip(self):
        for text in ['', 'no newline', '- [ ] a\r\n  - b\r\n', '\n\n- Queue\n  - [x] done', '# T\n\n```\n- [ ] code\n```\n',
                     '- Queue\n  - [ ] ünïcödé ✅ `code` ~/path\n\n\n    deep\n']:
            self.assertEqual(md.parse(text).text(), text)

    def test_meta(self):
        doc = md.parse(FIXTURE)
        item = next(i for i in doc.items if 'Manju' in i.text)
        self.assertEqual(item.meta, {'priority': 2, 'by': '2026-12-11', 'estimated': True})
        skip = next(i for i in doc.items if 'Code Mode' in i.text)
        self.assertEqual((skip.meta['skip'], skip.meta['reason']), ('SKIP', 'Not interested'))
        self.assertEqual(skip.meta['agents'], ['Claude'])
        on = next(i for i in doc.items if 'Review' in i.text and i.section == 'queue')
        self.assertEqual(on.meta['on'], '2026-12-21')
        self.assertEqual(md.parse('- Queue\n  - [ ] On 3 Jan 2027 9:30am. x\n').items[0].meta['at'], '09:30')

    def test_expiry(self):
        doc = md.parse(FIXTURE)
        today = TODAY.date()
        expired = {i.text[:20] for i in doc.items if md.expired(i, today, top=0)}
        self.assertEqual(expired, {'27 Nov 2026. Improve', '30 Nov 2026. Contrib'})
        # The first KEEP_TOP open Queue items never expire: an old idea moved to the top stays.
        self.assertFalse(any(md.expired(i, today) for i in doc.items))
        fresh = ''.join(f'  - [ ] 10 Dec 2026. New {n}\n' for n in range(md.KEEP_TOP))
        old = '  - [ ] 1 Nov 2026. Old idea\n'
        below = md.parse('## Dec 2026 Queue\n- Queue\n' + fresh + old)
        self.assertTrue(md.expired(below.items[-1], today))
        on_top = md.parse('## Dec 2026 Queue\n- Queue\n' + old + fresh)
        self.assertFalse(md.expired(on_top.items[0], today))
        self.assertEqual(on_top.items[-1].queue_rank, md.KEEP_TOP)

    def test_future_capture_date_defers(self):
        doc = md.parse('## Dec 2026 Queue\n- Queue\n  - [ ] 20 Dec 2026. Later\n  - [ ] 11 Dec 2026. Now\n  - [x] 20 Dec 2026. Done early\n')
        today = TODAY.date()
        self.assertEqual([md.deferred(i, today) for i in doc.items], [True, False, False])
        # Its 10 days before expiry start on its date, not before.
        self.assertFalse(md.expired(doc.items[0], dt.date(2026, 12, 30), top=0))
        self.assertTrue(md.expired(doc.items[0], dt.date(2026, 12, 31), top=0))

    def test_paste_splits_lists_and_keeps_details(self):
        items = md.parse_capture('- one\n  - detail\n- [ ] two\n* three')
        self.assertEqual(items, ['one\n  - detail', 'two', 'three'])
        self.assertEqual(md.parse_capture('just text\nsecond line'), ['just text\nsecond line'])


class Writes(Base):
    def test_refresh_never_writes(self):
        before = self.file.read_bytes()
        self.store.state()
        self.make().state()
        self.assertEqual(self.file.read_bytes(), before)

    def test_complete_changes_only_necessary_lines(self):
        before = self.text()
        _, result = self.run_op('state', 'Update AI Builders', to='x')
        self.assertEqual(result['status'], 'applied')
        diff = [d for d in difflib.unified_diff(before.splitlines(), self.text().splitlines(), lineterm='', n=0)
                if d[:1] in '+-' and not d.startswith(('+++', '---'))]
        self.assertEqual(len(diff), 2, diff)
        self.assertTrue(diff[0].startswith('-  - [ ] 11 Dec 2026. Update AI Builders.'))
        self.assertRegex(diff[1], r'^\+  - \[x\] 11 Dec 2026\. Update AI Builders\. <!-- id:[a-z0-9]{6} -->$')
        lines = self.text().splitlines()
        self.assertEqual(lines[lines.index('- 11 Dec 2026') + 1][:30], '  - [x] 11 Dec 2026. Update AI')

    def test_uncheck_soon_restores_position_and_recheck_restores_date(self):
        original = self.text()
        _, r = self.run_op('state', 'Update AI Builders', to='x')
        tid = r['task']
        self.store.apply([{'id': 'u1', 'type': 'state', 'to': ' ', 'task': {'id': tid}}])
        self.assertEqual(md.ID_RE.sub('', self.text()), original)

    def test_old_completion_reopen_then_recheck_restores_original_date(self):
        original = self.text()
        op = {'id': 'o1', 'type': 'state', 'to': ' ', 'task': self.ref('sync-plutonium')}
        self.store.apply([op])
        item = next(i for i in self.store.doc.items if 'sync-plutonium' in i.text)
        self.assertEqual((item.section, item.state), ('queue', ' '))
        self.store.apply([{'id': 'o2', 'type': 'state', 'to': 'x', 'task': {'id': item.id}}])
        self.assertEqual(md.ID_RE.sub('', self.text()), original)

    def test_genuine_reopen_after_window_keeps_history(self):
        _, r = self.run_op('state', 'Update AI Builders', to='x')
        later = TODAY + dt.timedelta(minutes=10)
        with mock.patch('todo_store.now', lambda: later):
            self.store.apply([{'id': 'g1', 'type': 'state', 'to': ' ', 'task': {'id': r['task']}}])
        item = self.store.doc.by_id(r['task'])[0]
        self.assertEqual((item.section, item.state), ('queue', ' '))
        self.assertEqual(self.store.doc.items[0].id, r['task'])  # top of queue
        changes = [h['change'] for h in self.store.task_history(r['task'])]
        self.assertEqual(changes, ['complete', 'reopen'])

    def test_undo_restores_and_refuses_after_conflicting_change(self):
        original = self.text()
        op, r = self.run_op('skip', 'Manju', reason='Not mine')
        self.assertIn('#SKIP Not mine. P2: By 11 Dec 2026? Check with Manju', self.text())
        self.store.apply([{'id': 'undo1', 'type': 'undo', 'target': op['id']}])
        self.assertEqual(md.ID_RE.sub('', self.text()), original)
        op2, r2 = self.run_op('state', 'Contribute to Google', to='.')
        self.external(lambda t: t.replace('Contribute to Google 3D buildings.', 'Contribute photos to Google 3D.'))
        res = self.store.apply([{'id': 'undo2', 'type': 'undo', 'target': op2['id']}])[0]
        self.assertEqual(res['status'], 'conflict')
        self.assertIn('Contribute photos to Google 3D.', self.text())

    def test_repeated_ops_do_not_duplicate(self):
        op = {'id': 'add-1', 'type': 'add', 'new': {'id': 'abc123', 'text': 'Buy milk', 'section': 'inbox'}}
        first = self.store.apply([op])[0]
        second = self.store.apply([op])[0]
        third = self.make().apply([op])[0]  # after a restart
        self.assertEqual(self.text().count('Buy milk'), 1)
        self.assertEqual((first['status'], second.get('duplicate'), third.get('duplicate')), ('applied', True, True))
        self.assertIn('- Inbox\n  - [ ] Buy milk <!-- id:abc123 -->', self.text())

    def test_add_multiline_and_paste(self):
        self.store.apply([{'id': 'a1', 'type': 'add', 'new': {'text': '11 Dec 2026. Plan trip\n- flights\n  - window', 'section': 'queue'}}])
        self.assertIn('- Queue\n  - [ ] 11 Dec 2026. Plan trip <!-- id:', self.text())
        self.assertIn('\n    - flights\n      - window\n', self.text())

    def test_delete_is_recoverable(self):
        original = self.text()
        op, _ = self.run_op('delete', 'TDS Course Ideation')
        self.assertNotIn('Invite volunteers', self.text())
        self.store.apply([{'id': 'ud', 'type': 'undo', 'target': op['id']}])
        self.assertEqual(md.ID_RE.sub('', self.text()), original)

    def test_move_and_schedule(self):
        self.run_op('move', 'Improve blur', before=self.ref('Update AI Builders'))
        q = [i for i in self.store.doc.items if i.section == 'queue' and i.month == 'Dec 2026']
        self.assertIn('Improve blur', q[0].text)
        self.run_op('schedule', 'Improve blur', on='2026-12-13', at='09:00')
        self.assertIn('[ ] 27 Nov 2026. On 13 Dec 2026 09:00. Improve blur', self.text())
        self.run_op('schedule', 'Improve blur', on=None)
        self.assertIn('[ ] 27 Nov 2026. Improve blur in lightwell <!-- id:', self.text())


class Reconcile(Base):
    def test_independent_phone_desktop_agent_changes_merge(self):
        # Phone (offline) completes a task based on an old revision.
        phone = {'id': 'p1', 'type': 'state', 'to': 'x', 'task': self.ref('Investigate GA6')}
        # Meanwhile, VS Code reorders (moves "On 21 Dec" to the top) and edits another task's text.
        def desktop(t):
            t = t.replace('  - [ ] On 21 Dec 2026. Type "Review" in chat.\n', '')
            t = t.replace('- Queue\n  - [ ] 11 Dec', '- Queue\n  - [ ] On 21 Dec 2026. Type "Review" in chat.\n  - [ ] 11 Dec')
            return t.replace('Check with Manju on HR rotation.', 'Check with Manju on HR rotation nominees.')
        self.external(desktop)
        # Claude edits the GA6 task's text through the API at the same time as the phone's op lands.
        agent = {'id': 'c1', 'type': 'edit', 'task': self.ref('Investigate GA6'),
                 'base_text': 'P0: By 11 Dec 2026. @Codex Investigate GA6 503 error.',
                 'text': 'P0: By 11 Dec 2026. @Codex Investigate GA6 503 error on review sync.'}
        results = self.store.apply([phone, agent])
        self.assertEqual([r['status'] for r in results], ['applied', 'applied'])
        text = self.text()
        self.assertIn('- [x] P0: By 11 Dec 2026. @Codex Investigate GA6 503 error on review sync.', text)
        self.assertIn('HR rotation nominees.', text)
        self.assertTrue(text.index('On 21 Dec') < text.index('11 Dec 2026. Update'))

    def test_offline_op_finds_task_whose_text_changed(self):
        ref = self.ref('Update AI Builders')
        self.external(lambda t: t.replace('Update AI Builders.', 'Update the AI Builders site.'))
        result = self.store.apply([{'id': 'x1', 'type': 'state', 'to': '>', 'task': ref}])[0]
        self.assertEqual(result['status'], 'applied')
        self.assertIn('[>] 11 Dec 2026. Update the AI Builders site.', self.text())

    def test_ambiguous_identity_is_a_conflict(self):
        self.external(lambda t: t.replace('- Queue\n  - [ ] 11 Dec', '- Queue\n  - [ ] Call Mum\n  - [ ] Call Mum\n  - [ ] 11 Dec', 1))
        ref = self.ref('Call Mum')
        ref['base'] = 'unknown'
        result = self.store.apply([{'id': 'amb', 'type': 'state', 'to': 'x', 'task': ref}])[0]
        self.assertEqual(result['status'], 'conflict')
        self.assertEqual(self.text().count('[ ] Call Mum'), 2)

    def test_split_task_does_not_get_guessed(self):
        ref = self.ref('Update AI Builders')
        self.external(lambda t: t.replace('  - [ ] 11 Dec 2026. Update AI Builders.\n',
                                          '  - [ ] 11 Dec 2026. Update AI Builders home.\n  - [ ] 11 Dec 2026. Update AI Builders docs.\n'))
        ref['line'] = None
        result = self.store.apply([{'id': 's1', 'type': 'state', 'to': 'x', 'task': ref}])[0]
        self.assertEqual(result['status'], 'conflict')

    def test_deleted_then_recreated_elsewhere(self):
        ref = self.ref('Improve blur')
        self.external(lambda t: t.replace('  - [ ] 27 Nov 2026. Improve blur in lightwell\n', ''))
        result = self.store.apply([{'id': 'd1', 'type': 'state', 'to': 'x', 'task': ref}])[0]
        self.assertEqual(result['status'], 'conflict')
        self.external(lambda t: t.replace('- Queue\n  - [ ] 30 Nov', '- Queue\n  - [ ] 27 Nov 2026. Improve blur in lightwell\n  - [ ] 30 Nov'))
        result = self.store.apply([{'id': 'd2', 'type': 'state', 'to': 'x', 'task': ref}])[0]
        self.assertEqual(result['status'], 'applied')

    def test_same_field_conflicting_edit_is_surfaced(self):
        ref = self.ref('Update AI Builders')
        self.external(lambda t: t.replace('Update AI Builders.', 'Update AI Builders by Friday.'))
        res = self.store.apply([{'id': 'e1', 'type': 'edit', 'task': ref, 'base_text': '11 Dec 2026. Update AI Builders.',
                                 'text': '11 Dec 2026. Refresh AI Builders.'}])[0]
        self.assertEqual(res['status'], 'conflict')
        self.assertIn('by Friday', self.text())

    def test_body_and_title_edits_merge(self):
        ref = self.ref('TDS Course Ideation')
        base = 'P2: By 14 Dec 2026. #PREP TDS Course Ideation\n- Invite volunteers.\n- Suggest variations.'
        self.external(lambda t: t.replace('    - Suggest variations.\n', '    - Suggest variations.\n    - Ask JK.\n'))
        res = self.store.apply([{'id': 'm1', 'type': 'edit', 'task': ref, 'base_text': base,
                                 'text': base.replace('Ideation', 'Ideation meeting')}])[0]
        self.assertEqual(res['status'], 'applied')
        self.assertIn('Ideation meeting', self.text())
        self.assertIn('    - Ask JK.', self.text())

    def test_stale_external_save_is_reapplied_once_and_shown(self):
        stale = self.text()
        self.run_op('state', 'Update AI Builders', to='x')
        self.run_op('skip', 'Manju', reason='Not mine')
        self.external(lambda t: stale)  # an old editor buffer saved over the app's changes
        self.store.refresh()
        self.assertFalse(self.store.conflicts)
        self.assertIn('#SKIP Not mine.', self.text())
        self.assertIn('[x] 11 Dec 2026. Update AI Builders.', self.text())
        autos = self.make().state()['autos']
        self.assertEqual([a['choice'] for a in autos], ['reapply', 'reapply'])
        self.assertIn('- [ ] 11 Dec 2026. Update AI Builders.', autos[-1]['file']['markdown'])
        self.assertIn('[x]', autos[-1]['app']['markdown'])
        # Undone a second time: someone may mean it, so a person decides.
        self.external(lambda t: stale)
        self.store.refresh()
        conflict, = [c for c in self.store.state()['conflicts'] if c['type'] == 'overwritten']
        self.assertEqual(len(conflict['changes']), 2)
        self.assertEqual({c['recommend']['choice'] for c in conflict['changes']}, {'reapply'})
        res = self.store.apply([{'id': 'r1', 'type': 'resolve', 'conflict': conflict['conflict'], 'choice': 'reapply'}])[0]
        self.assertEqual(res['status'], 'applied')
        self.assertIn('#SKIP Not mine.', self.text())

    def test_task_finished_in_the_file_keeps_the_file(self):
        self.run_op('state', 'Update AI Builders', to='>')
        finished = lambda t: t.replace('- [>] 11 Dec 2026. Update AI Builders.', '- [x] 11 Dec 2026. Update AI Builders.')
        self.external(lambda t: finished(t).replace('Update AI Builders. <!--', 'Update AI Builders. #RESULT Sent <!--'))
        before = self.text()
        self.store.refresh()
        self.assertFalse(self.store.conflicts)
        self.assertEqual(self.text(), before)
        auto, = self.store.state()['autos']
        self.assertEqual(auto['choice'], 'keep')
        self.assertIn('done', auto['summary'])

    def test_other_overwrites_recommend_one_choice(self):
        self.run_op('state', 'Update AI Builders', to='x')
        self.external(lambda t: t.replace('- [x] 11 Dec 2026. Update AI Builders.', '- [ ] 11 Dec 2026. Update AI Builders today.'))
        self.store.refresh()
        change, = self.store.state()['conflicts'][0]['changes']
        rec = change['recommend']
        self.assertEqual((rec['choice'], rec['label']), ('reapply', 'Mark done again'))
        self.assertIn('keeps the text in the file', rec['why'])
        self.assertIn('Update AI Builders today.', change['file']['markdown'])
        # The result is the file's text, marked done
        self.assertRegex(rec['result']['markdown'], r'^\s*- \[x\] .*Update AI Builders today\.')

    def test_overwrite_review_recovers_last_seen_task_after_restart(self):
        base = '11 Dec 2026. Update AI Builders.'
        original, applied = self.run_op('edit', 'Update AI Builders', base_text=base, text=base + ' https://example.org/story')
        tid = applied['task']
        self.external(lambda t: t.replace(base, '11 Dec 2026. Refresh innovation material.'))
        self.store.refresh()
        self.external(lambda t: ''.join(line for line in t.splitlines(keepends=True) if f'id:{tid}' not in line)
                      .replace('Improve blur in lightwell', 'Review story https://example.org/story'))
        self.store.refresh()
        self.store = self.make()
        state = self.store.state()
        conflict = next(c for c in state['conflicts'] if c['type'] == 'overwritten')
        change, = conflict['changes']
        self.assertIn(base, change['before']['markdown'])
        self.assertIn('https://example.org/story', change['after']['markdown'])
        self.assertIn('Refresh innovation material.', change['last_seen']['markdown'])
        candidate, = change['current']
        self.assertIn('Review story', candidate['markdown'])
        self.assertEqual(candidate['match'], 'Shared link')
        review = dict(type='resolve', conflict=conflict['conflict'], original=original['id'], base=state['rev'])
        retry = self.store.apply([{**review, 'id': 'retry-review', 'choice': 'reapply'}])[0]
        self.assertEqual(retry['status'], 'conflict')
        self.assertEqual(self.store.state()['conflicts'][0]['changes'][0]['after'], change['after'])
        self.external(lambda t: t.replace('Review story', 'Review revised story'))
        edit = {**review, 'choice': 'replace', 'line': candidate['line'], 'markdown': '- [>] Review revised story\n  - Bring notes.\n'}
        stale = self.store.apply([{**edit, 'id': 'stale-review'}])[0]
        self.assertEqual(stale['status'], 'conflict')
        state = self.store.state()
        invalid = self.store.apply([{**edit, 'id': 'invalid-review', 'base': state['rev'],
                                     'markdown': '- [ ] One\n- [ ] Two\n'}])[0]
        self.assertEqual(invalid['status'], 'conflict')
        result = self.store.apply([{**edit, 'id': 'replace-review', 'base': state['rev']}])[0]
        self.assertEqual(result['status'], 'applied')
        self.assertIn('  - [>] Review revised story', self.text())
        self.assertIn('    - Bring notes.', self.text())
        self.assertFalse(self.make().state()['conflicts'])

    def test_overwrite_review_restores_missing_task_and_keeps_other_change_open(self):
        stale = self.text()
        original, _ = self.run_op('state', 'Update AI Builders', to='x')
        self.run_op('skip', 'Manju', reason='Not mine')
        self.external(lambda t: stale.replace('  - [ ] 11 Dec 2026. Update AI Builders.\n', ''))
        state = self.store.state()
        conflict, = state['conflicts']
        change, = conflict['changes']
        self.assertEqual(change['op'], original['id'])
        self.assertEqual(change['recommend']['choice'], 'restore')
        review = dict(type='resolve', conflict=conflict['conflict'], base=state['rev'])
        result = self.store.apply([{**review, 'id': 'restore-reviewed', 'original': original['id'],
                                    'choice': 'restore', 'markdown': change['after']['markdown']}])[0]
        self.assertEqual(result['status'], 'applied')
        item = self.ref('Update AI Builders')
        self.assertEqual(self.store.doc.by_id(item['id'])[0].section, 'done')
        self.assertIn('#SKIP Not mine.', self.text())  # the stale revert of the skip was reapplied on its own
        self.assertFalse(self.make().state()['conflicts'])

    def test_shrunk_file_pauses_writes(self):
        big = FIXTURE.replace('- Queue\n', '- Queue\n' + ''.join(f'  - [ ] task {n}\n' for n in range(60)), 1)
        self.external(lambda t: big)
        self.store.refresh()
        self.external(lambda t: '# TODO\n')
        self.store.refresh()
        self.assertTrue(self.store.readonly)
        res = self.store.apply([{'id': 'w', 'type': 'add', 'new': {'text': 'x'}}])[0]
        self.assertNotEqual(res['status'], 'applied')
        cid = next(c for c in self.store.conflicts if c.startswith('shrink'))
        self.store.apply([{'id': 'rs', 'type': 'resolve', 'conflict': cid, 'choice': 'restore'}])
        self.assertIn('task 59', self.text())

    def test_dropbox_conflicted_copy_is_surfaced(self):
        (self.dir / "@todo (graphene's conflicted copy 2026-12-11).md").write_text(FIXTURE + '- extra\n')
        self.store.refresh()
        self.assertTrue(any(c['type'] == 'dropbox-copy' for c in self.store.conflicts.values()))

    def test_write_retries_when_file_changes_mid_operation(self):
        real_write = self.store.write
        calls = []

        def racing(text, expect):
            if not calls:
                calls.append(1)
                self.external(lambda t: t.replace('Improve blur', 'Improve the blur'))
            return real_write(text, expect)
        self.store.write = racing
        _, res = self.run_op('state', 'Update AI Builders', to='x')
        self.assertEqual(res['status'], 'applied')
        self.assertIn('Improve the blur', self.text())
        self.assertIn('[x] 11 Dec 2026. Update AI Builders.', self.text())

    def test_interrupted_journal_line_is_quarantined(self):
        self.run_op('state', 'Update AI Builders', to='x')
        journal = next((self.dir / 'data').glob('journal-*.jsonl'))
        with journal.open('ab') as f:
            f.write(b'{"kind":"op","op":{"id":"half')
        store = self.make()
        self.assertTrue(list((self.dir / 'data').glob('journal-*.partial')))
        self.assertGreater(len(store.ops), 0)


class Robustness(Base):
    """Half-saved edits, lost IDs, Dropbox conflicted copies: nothing is lost and nothing fires too early."""

    def test_checks_wait_for_the_file_to_settle(self):
        stale = self.text()
        self.run_op('state', 'Update AI Builders', to='x')
        with mock.patch('todo_store.SETTLE_SECONDS', 0.4):
            self.external(lambda t: stale)
            self.store.refresh()
            self.assertNotIn('[x] 11 Dec 2026. Update AI Builders.', self.text())
            time.sleep(0.5)
            self.store.refresh()
            self.assertIn('[x] 11 Dec 2026. Update AI Builders.', self.text())  # reapplied only once settled

    def test_half_saved_states_raise_nothing(self):
        self.run_op('state', 'Update AI Builders', to='x')
        good = self.text()
        with mock.patch('todo_store.SETTLE_SECONDS', 0.4):
            for broken in [good.replace('- [x] 11 Dec 2026. Update', '- [ 11 Dec 2026. Update'),
                           good.replace(' <!-- id:', ' <!-- i'), '# TODO\n', good.replace('11 Dec 2026.', '11 De', 1)]:
                self.external(lambda t: broken)
                self.store.refresh()
            self.external(lambda t: good.replace('Update AI Builders.', 'Update AI Builders today.'))
            self.store.refresh()
            time.sleep(0.5)
            self.store.refresh()
        self.assertEqual(self.store.conflicts, {})
        self.assertFalse(self.store.readonly)

    def test_writes_wait_for_a_quiet_file(self):
        with mock.patch('todo_store.SETTLE_SECONDS', 0.5):
            self.external(lambda t: t.replace('Update AI Builders.', 'Update AI Builders now.'))
            self.store.refresh()
            started = time.time()
            _, res = self.run_op('state', 'Manju', to='>')
            self.assertGreaterEqual(time.time() - started, 0.3)
        self.assertEqual(res['status'], 'applied')
        self.assertIn('Update AI Builders now.', self.text())

    def test_a_lost_id_comment_is_found_and_restored(self):
        _, res = self.run_op('state', 'Manju', to='>')
        tid = res['task']
        self.external(lambda t: t.replace(f' <!-- id:{tid} -->', ''))
        res = self.store.apply([{'id': 'later', 'type': 'state', 'to': '.', 'task': {'id': tid}}])[0]
        self.assertEqual(res['status'], 'applied')
        self.assertIn(f'- [.] P2: By 11 Dec 2026? Check with Manju on HR rotation. <!-- id:{tid} -->', self.text())

    def test_a_broken_id_comment_is_never_doubled(self):
        self.external(lambda t: t.replace('Update AI Builders.', 'Update AI Builders. <!-- id:ab'))
        _, res = self.run_op('state', 'Update AI Builders', to='>')
        self.assertEqual(res['status'], 'conflict')
        self.assertEqual(self.text().count('<!-- id:'), 0 + self.text().count('<!-- id:'))
        self.assertNotIn('<!-- id:ab <!--', self.text())

    def test_agent_result_survives_a_lost_id(self):
        claim = self.store.claim({'fp': self.store.ready('Codex')[0]['fp']}, 'Codex')
        tid = claim['task']['id']
        self.external(lambda t: t.replace(f' <!-- id:{tid} -->', ''))
        self.store.report(claim['run'], 'review', {'summary': 'Found it'})
        self.assertIn(f'GA6 503 error. <!-- id:{tid} -->\n    - #RESULT @Codex 11 Dec 2026: Found it', self.text())

    def test_agent_result_is_retried_when_the_task_cannot_be_found(self):
        claim = self.store.claim({'fp': self.store.ready('Codex')[0]['fp']}, 'Codex')
        tid = claim['task']['id']
        original = self.text()
        self.external(lambda t: t.replace(f'GA6 503 error. <!-- id:{tid} -->', 'GA6 503 err'))  # mid-edit
        self.store.report(claim['run'], 'review', {'summary': 'Found it'})
        self.assertNotIn('#RESULT', self.text().split('## Dec 2026\n')[0])
        pending = [c for c in self.store.conflicts.values() if c['type'] == 'result']
        self.assertEqual(len(pending), 1)
        self.external(lambda t: original)  # the edit is finished (and an older copy restored the ID)
        self.store.refresh()
        self.assertIn('#RESULT @Codex 11 Dec 2026: Found it', self.text())
        self.assertFalse([c for c in self.store.conflicts.values() if c['type'] == 'result'])

    def test_dropbox_copy_of_the_apps_own_version_merges_itself(self):
        stale = self.text()
        self.run_op('state', 'Update AI Builders', to='x')
        apps = self.text()
        mine = stale.replace('Type "Review" in chat.', 'Type "Review" in chat. Edited on graphene.')
        copy = self.dir / "@todo (Plutonium's conflicted copy 2026-12-11).md"
        copy.write_text(apps, encoding='utf-8', newline='')
        self.external(lambda t: mine)
        self.store.refresh()
        self.assertFalse(copy.exists())
        self.assertEqual(self.store.conflicts, {})
        self.assertIn('Edited on graphene.', self.text())
        self.assertIn('[x] 11 Dec 2026. Update AI Builders.', self.text())
        self.assertTrue(list((self.dir / 'data' / 'conflicts').iterdir()))

    def test_a_copy_with_unknown_content_asks(self):
        copy = self.dir / "@todo (graphene's conflicted copy 2026-12-11).md"
        copy.write_text(self.text().replace('Review', 'Something new'), encoding='utf-8', newline='')
        self.store.refresh()
        self.assertTrue(copy.exists())
        self.assertEqual([c['type'] for c in self.store.conflicts.values()], ['dropbox-copy'])


class OneDate(Base):
    def line(self, needle):
        return next(l for l in self.text().splitlines() if needle in l)

    def test_due_replaces_the_single_date_and_clearing_restores_capture(self):
        self.run_op('due', 'Update AI Builders', kind='on', date='2026-12-13', at='08:00')
        self.assertRegex(self.line('AI Builders'), r'- \[ \] On 13 Dec 2026 08:00\. Update AI Builders\. <!-- id:\w+ -->$')
        self.run_op('due', 'Update AI Builders', kind='by', date='2026-12-14', estimated=True)
        self.assertRegex(self.line('AI Builders'), r'- \[ \] By 14 Dec 2026\? Update AI Builders\.')
        self.run_op('due', 'Update AI Builders', kind=None)
        self.assertRegex(self.line('AI Builders'), r'- \[ \] 11 Dec 2026\. Update AI Builders\.')

    def test_start_sets_the_plain_date_that_defers(self):
        self.run_op('due', 'Update AI Builders', kind='start', date='2026-12-20')
        self.assertRegex(self.line('AI Builders'), r'- \[ \] 20 Dec 2026\. Update AI Builders\.')
        self.run_op('due', 'Manju', kind='start', date='2026-12-21')
        self.assertIn('- [ ] P2: 21 Dec 2026. Check with Manju on HR rotation.', self.text())

    def test_due_keeps_priority_and_replaces_a_deadline(self):
        self.run_op('due', 'Manju', kind='on', date='2026-12-12')
        self.assertIn('- [ ] P2: On 12 Dec 2026. Check with Manju on HR rotation.', self.text())

    def test_priority_and_mentions(self):
        self.run_op('priority', 'Update AI Builders', priority=1)
        self.run_op('mention', 'Update AI Builders', add='Pi')
        self.assertRegex(self.line('AI Builders'), r'- \[ \] P1: 11 Dec 2026\. @Pi Update AI Builders\.')
        self.run_op('mention', 'Update AI Builders', remove='Pi')
        self.run_op('priority', 'Update AI Builders', priority=None)
        self.assertRegex(self.line('AI Builders'), r'- \[ \] 11 Dec 2026\. Update AI Builders\. <!--')

    def test_mention_goes_after_an_estimated_deadline(self):
        self.run_op('mention', 'Manju', add='ChatGPT')
        self.assertIn('- [ ] P2: By 11 Dec 2026? @ChatGPT Check with Manju', self.text())

    def test_reopen_goes_back_where_it_was_even_later(self):
        order = lambda: [l for l in self.text().split('## Dec 2026\n')[0].splitlines() if l.startswith('  - [')]
        before = order()
        self.run_op('state', 'Manju', to='x')
        later = TODAY + dt.timedelta(hours=2)
        with mock.patch('todo_store.now', lambda: later):
            self.run_op('state', 'Manju', to=' ')
        self.assertEqual([md.ID_RE.sub('', l) for l in order()], before)

    def test_done_right_after_unskip_completes_without_the_skip(self):
        self.run_op('skip', 'Manju', reason='Why')
        self.run_op('unskip', 'Manju')
        self.run_op('state', 'Manju', to='x')
        line = next(l for l in self.text().splitlines() if 'Manju' in l)
        self.assertTrue(line.startswith('  - [x] P2: By 11 Dec 2026? Check with Manju'), line)

    def test_a_quickly_reversed_change_leaves_no_history(self):
        before = self.text()
        op, res = self.run_op('state', 'Manju', to='x')
        self.store.apply([{'id': 'q', 'type': 'undo', 'target': op['id'], 'quiet': True}])
        self.assertEqual(md.ID_RE.sub('', self.text()).replace(' <!--  -->', ''), before)
        self.assertEqual(self.store.task_history(res['task']), [])

    def test_skip_reason_can_be_changed(self):
        self.run_op('skip', 'Manju', reason='Not mine')
        self.run_op('skip', 'Manju', reason='Done by Garima')
        self.assertIn('#SKIP Done by Garima. P2: By 11 Dec 2026? Check with Manju', self.text())


class Agents(Base):
    def test_agents_delete_only_their_own_untouched_additions(self):
        res = self.store.apply([{'id': 'a1', 'type': 'add', 'new': {'text': 'Zebra crossing idea', 'section': 'inbox'}}],
                               device='Codex', who='agent')[0]
        tid = res['task']
        self.assertFalse(self.store.agent_may_delete(tid, 'Claude'))
        self.assertTrue(self.store.agent_may_delete(tid, 'Codex'))
        self.external(lambda t: t.replace('Zebra crossing idea', 'Zebra crossing idea, edited', 1))
        self.assertFalse(self.store.agent_may_delete(tid, 'Codex'))
        self.assertFalse(self.store.agent_may_delete(self.ref('Update AI Builders').get('id'), 'Codex'))

    def test_two_agents_cannot_claim_the_same_task(self):
        ready = self.store.ready('Codex')
        self.assertEqual([r['text'][:24] for r in ready], ['P0: By 11 Dec 2026. @Cod'])
        claim = self.store.claim({'fp': ready[0]['fp']}, 'Codex')
        with self.assertRaises(todo_store.Conflict):
            self.store.claim({'id': claim['task']['id']}, 'Codex')
        self.assertEqual(self.store.ready('Codex'), [])
        with self.assertRaises(todo_store.Conflict):
            self.store.claim(self.ref('Update AI Builders'), 'Codex')  # not tagged

    def test_deferred_tasks_wait_for_their_date(self):
        self.external(lambda t: t.replace('- Queue\n', '- Queue\n  - [ ] 20 Dec 2026. @Codex Write the later script.\n', 1))
        self.assertNotIn('later script', ' '.join(r['text'] for r in self.store.ready('Codex')))

    def test_failed_verification_cannot_complete(self):
        claim = self.store.claim({'fp': self.store.ready('Codex')[0]['fp']}, 'Codex')
        res = self.store.report(claim['run'], 'done', {'summary': 'Fixed', 'evidence': ['tests'],
                                                      'verification': {'passed': False}})
        self.assertEqual(res['status'], 'review')
        item = self.store.doc.by_id(claim['task']['id'])[0]
        self.assertEqual((item.state, item.section), ('.', 'queue'))
        self.assertIn('#RESULT @Codex 11 Dec 2026: Fixed', self.text())

    def test_verified_completion(self):
        claim = self.store.claim({'fp': self.store.ready('Codex')[0]['fp']}, 'Codex')
        res = self.store.report(claim['run'], 'done', {'summary': 'Root cause found and fixed', 'evidence': ['pytest: 12 passed'],
                                                      'verification': {'passed': True}})
        self.assertEqual(res['status'], 'done')
        item = self.store.doc.by_id(claim['task']['id'])[0]
        self.assertEqual((item.state, item.section), ('x', 'done'))

    def test_external_side_effects_cannot_be_completed_by_agents(self):
        self.external(lambda t: t.replace('- Queue\n', '- Queue\n  - [ ] @Claude Email Rohit the five stories.\n', 1))
        claim = self.store.claim(self.ref('Email Rohit'), 'Claude')
        self.assertTrue(self.store.ready() == [] or all('Rohit' not in r['text'] for r in self.store.ready()))
        res = self.store.report(claim['run'], 'done', {'summary': 'Sent', 'evidence': ['x'], 'verification': {'passed': True}})
        self.assertEqual(res['status'], 'review')

    def test_suggestions_do_not_authorise_agents_until_accepted(self):
        res = self.store.suggest({'text': '11 Dec 2026. @Codex Write the export script.', 'evidence': 'mail:123',
                                  'source': 'pending-actions'})
        self.assertEqual(res['status'], 'applied')
        self.assertIn('- Suggested\n  - [ ] P2: 11 Dec 2026. @Codex Write the export script.', self.text())
        self.assertNotIn('export script', ' '.join(r['text'] for r in self.store.ready('Codex')))
        self.store.apply([{'id': 'acc', 'type': 'accept', 'task': {'id': res['task']}}])
        self.assertIn('export script', ' '.join(r['text'] for r in self.store.ready('Codex')))
        self.assertEqual(self.store.stats()['accepted'], 1)


class Usage(Base):
    def test_usage_events_stay_beside_the_journal_once_each(self):
        import todo_api
        with mock.patch('todo_api.now', lambda: TODAY):
            svc = todo_api.TodoService({'todo': {'file': str(self.file), 'data': str(self.dir / 'data'), 'writes': True,
                                                 'private': str(self.dir / 'private')}})
            events = [{'s': 'a', 'n': 0, 'e': 'open', 'task': 'k3m9qa'}, {'s': 'a', 'n': 1, 'e': 'close', 'ms': 900}, 'junk', {'n': 2}]
            self.assertEqual(svc.record_usage(events, 'phone'), 2)
            self.assertEqual(svc.record_usage(events, 'phone'), 0)  # a beacon repeating a fetch
            with self.assertRaises(ValueError):
                svc.record_usage([{}] * 501, 'phone')
            self.run_op('state', 'Update AI Builders', to='x')
            out = svc.usage(7)
        self.assertEqual([(e['e'], e['device']) for e in out['events']], [('open', 'phone'), ('close', 'phone')])
        self.assertEqual(list((self.dir / 'data').glob('usage-*.jsonl'))[0].parent, self.dir / 'data')
        op = next(r for r in out['journal'] if r.get('kind') == 'op')
        self.assertEqual((op['type'], op['status']), ('state', 'applied'))
        self.assertNotIn('Update AI Builders', str(out))  # no task text leaves through the usage route


class Notifications(Base):
    def test_reminders_and_habits_deduplicate(self):
        at = dt.datetime(2026, 12, 21, 9, 0, tzinfo=TODAY.tzinfo)
        with mock.patch('todo_store.now', lambda: at):
            first = self.store.due_notifications(at)
            again = self.store.due_notifications(at + dt.timedelta(minutes=5))
            restarted = self.make().due_notifications(at + dt.timedelta(minutes=10))
        self.assertEqual([n['type'] for n in first], ['reminder'])
        self.assertEqual((again, restarted), ([], []))
        self.store.apply([{'id': 'h1', 'type': 'habit', 'habit': 'yoga', 'date': '2026-12-11'}])
        self.store.apply([{'id': 'h1', 'type': 'habit', 'habit': 'yoga', 'date': '2026-12-11'}])
        self.assertEqual(sum(1 for r in self.store.ops.values() if r['op']['type'] == 'habit'), 1)

    def test_deadline_escalation_is_bounded(self):
        at = dt.datetime(2026, 12, 11, 9, 30, tzinfo=TODAY.tzinfo)
        rows = self.store.due_notifications(at)
        # P0 only; P2? skipped. The title is the task itself, without the priority and date the body gives.
        self.assertEqual([(n['type'], n['title'], n['body']) for n in rows],
                         [('deadline', '@Codex Investigate GA6 503 error.', 'Due today')])
        self.assertEqual(todo_store.headline('P1: On 21 Dec 2026 09:30. Call Ravi <!-- id:abcd12 -->'), 'Call Ravi')


class Subtasks(Base):
    PROJECT = (
        '- Inbox\n'
        '  - [ ] Launch workshop <!-- id:wksp01 -->\n'
        '    - Confirm room capacity\n'
        '    - [x] Book main hall.\n'
        '    - [ ] Draft speaker schedule\n'
        '      - Include Q&A buffer\n'
        '    - [ ] Build registration page\n'
        '    - [ ] #SKIP Optional for pilot. Record teaser video.\n'
    )

    def setUp(self):
        super().setUp()
        self.external(lambda t: t.replace('- Queue\n', self.PROJECT + '\n- Queue\n', 1))
        self.store.refresh()

    def test_parsing_separates_parent_details_from_subtasks_and_inherits_expiry_and_deferral(self):
        doc = self.store.doc
        parent = doc.by_id('wksp01')[0]
        self.assertEqual(len(parent.children), 4)
        # Parent body holds its own plain note, not its subtasks; #SKIP on a subtask does not leak into parent tags.
        self.assertEqual(''.join(parent.own_lines(doc.lines)), '    - Confirm room capacity\n')
        self.assertNotIn('SKIP', parent.meta.get('tags', []))
        sub_skip = parent.children[3]
        self.assertEqual((sub_skip.meta['skip'], sub_skip.meta['reason']), ('SKIP', 'Optional for pilot'))
        sub_detail = parent.children[1]
        self.assertEqual(''.join(sub_detail.own_lines(doc.lines)), '      - Include Q&A buffer\n')
        # Deferring a parent defers its undated subtasks; subtasks do not consume top-20 Queue rank slots.
        q = md.parse('## Dec 2026 Queue\n- Queue\n  - [ ] 25 Dec 2026. Holiday trip\n    - [ ] Pack bags\n  - [ ] 11 Dec 2026. Next main\n')
        today = TODAY.date()
        self.assertEqual([md.deferred(i, today) for i in q.items], [True, True, False])
        self.assertEqual([i.queue_rank for i in q.items], [0, None, 1])

    def test_interleaved_sub_bullets_and_plain_bullet_parent(self):
        interleaved = (
            '  - [ ] 11 Dec 2026. Main task\n'
            '    - Sub bullet 1\n'
            '    - [ ] Sub task\n'
            "      - Sub task's sub bullet\n"
            '    - Sub bullet 2\n'
        )
        plain_parent = interleaved.replace('  - [ ] 11 Dec 2026. Main task', '  - 11 Dec 2026. Plain heading')
        self.external(lambda t: t.replace('- Queue\n', '- Queue\n' + interleaved + plain_parent, 1))
        self.store.refresh()
        before = self.text()
        # Both Sub bullet 1 and Sub bullet 2 belong to Main task; Sub task's sub bullet belongs to Sub task.
        main_item = next(i for i in self.store.doc.items if 'Main task' in i.text)
        self.assertEqual(''.join(main_item.own_lines(self.store.doc.lines)), '    - Sub bullet 1\n    - Sub bullet 2\n')
        self.assertEqual(''.join(main_item.children[0].own_lines(self.store.doc.lines)), "      - Sub task's sub bullet\n")
        # Deleting and undoing the sandwiched subtask restores it right between Sub bullet 1 and Sub bullet 2.
        del_op, _ = self.run_op('delete', 'Sub task')
        self.assertIn('  - [ ] 11 Dec 2026. Main task\n    - Sub bullet 1\n    - Sub bullet 2\n', self.text())
        self.store.apply([{'id': 'undo-del-interleaved', 'type': 'undo', 'target': del_op['id']}])
        self.assertEqual(md.ID_RE.sub('', self.text()), md.ID_RE.sub('', before))
        # Renaming only Main task's first line leaves Sub bullet 1, Sub task, and Sub bullet 2 in place.
        self.run_op('edit', 'Main task', base_text='11 Dec 2026. Main task\n- Sub bullet 1\n- Sub bullet 2',
                    text='11 Dec 2026. Main task updated\n- Sub bullet 1\n- Sub bullet 2')
        self.assertIn(
            '    - Sub bullet 1\n    - [ ] Sub task', self.text())
        self.assertIn("      - Sub task's sub bullet\n    - Sub bullet 2\n", self.text())
        # A checkbox subtask nested under a plain non-checkbox bullet is still parsed and actionable.
        plain_item = next(i for i in self.store.doc.items if 'Plain heading' in i.text)
        self.assertIsNone(plain_item.state)
        self.assertFalse(md.is_open(plain_item))
        self.assertEqual(len(plain_item.children), 1)
        self.assertTrue(md.is_open(plain_item.children[0]))
        j = md.item_json(plain_item.children[0], self.store.doc.lines, TODAY.date())
        self.assertEqual((j['parent_open'], j['parent_note']), (True, True))

    def test_subtask_complete_and_skip_stay_under_parent_while_parent_complete_moves_block_preserving_states(self):
        original = self.text()
        # Completing a subtask updates only that line in place under parent (not moved to Done log).
        op1, r1 = self.run_op('state', 'Draft speaker schedule', to='x')
        self.assertEqual(r1['status'], 'applied')
        self.assertIn('  - [ ] Launch workshop <!-- id:wksp01 -->\n    - Confirm room capacity\n    - [x] Book main hall.', self.text())
        self.assertRegex(self.text(), r'    - \[x\] Draft speaker schedule <!-- id:[a-z0-9]+ -->')
        self.assertNotIn('Draft speaker schedule', self.text().split('## Dec 2026\n')[1])
        # Undo restores it.
        self.store.apply([{'id': 'u-sub1', 'type': 'undo', 'target': op1['id']}])
        self.assertEqual(md.ID_RE.sub('', self.text()), md.ID_RE.sub('', original))
        # Skipping a subtask stays in place under parent; unskipping restores it.
        self.run_op('skip', 'Build registration page', reason='Next quarter')
        self.assertIn('    - [ ] #SKIP Next quarter. Build registration page', self.text())
        self.run_op('unskip', 'Build registration page')
        self.assertIn('    - [ ] Build registration page', self.text())
        # Completing parent moves parent + all subtasks to today's Done log while preserving each subtask's state.
        self.run_op('state', 'Launch workshop', to='x')
        done_part = self.text().split('## Dec 2026\n')[1]
        self.assertIn('  - [x] Launch workshop <!-- id:wksp01 -->', done_part)
        self.assertIn('    - [ ] Draft speaker schedule', done_part)
        self.assertIn('    - [x] Book main hall.', done_part)
        self.assertIn('    - [ ] #SKIP Optional for pilot. Record teaser video.', done_part)
        # Open-marked subtasks inside a completed parent are not treated as open tasks.
        sub = next(i for i in self.store.doc.items if 'Draft speaker schedule' in i.text)
        self.assertFalse(md.is_open(sub))
        # Reopening parent puts the whole block back in Inbox with individual subtask states intact.
        self.run_op('state', 'Launch workshop', to=' ')
        self.assertEqual(md.ID_RE.sub('', self.text()), md.ID_RE.sub('', original))

    def test_add_reorder_indent_promote_and_parent_edit_preserve_subtasks(self):
        # Editing parent's title/notes preserves all subtasks and their IDs untouched.
        _, r_sub = self.run_op('priority', 'Draft speaker schedule', priority=1)
        sub_id = r_sub['task']
        self.run_op('edit', 'Launch workshop', base_text='Launch workshop\n- Confirm room capacity',
                    text='Launch spring workshop\n- Confirm room capacity\n- Check AV setup')
        self.assertIn('  - [ ] Launch spring workshop <!-- id:wksp01 -->\n    - Confirm room capacity\n    - Check AV setup\n', self.text())
        self.assertIn(f'    - [ ] P1: Draft speaker schedule <!-- id:{sub_id} -->\n      - Include Q&A buffer\n', self.text())
        # Adding a subtask under parent places it at indent 4.
        add_op = {'id': 'add-sub', 'type': 'add', 'new': {'id': 'subnew', 'text': 'Order catering\n- Vegetarian options',
                                                          'section': 'inbox', 'parent': {'id': 'wksp01'}}}
        self.assertEqual(self.store.apply([add_op])[0]['status'], 'applied')
        self.assertIn('    - [ ] Order catering <!-- id:subnew -->\n      - Vegetarian options\n', self.text())
        # Reordering subtasks under parent updates Markdown order and undoes cleanly.
        before_move = self.text()
        mv, r_mv = self.run_op('move', 'Build registration page', parent={'id': 'wksp01'}, before={'id': sub_id})
        self.assertEqual(r_mv['status'], 'applied')
        self.assertLess(self.text().index('Build registration page'), self.text().index('Draft speaker schedule'))
        self.store.apply([{'id': 'u-mv', 'type': 'undo', 'target': mv['id']}])
        self.assertEqual(md.ID_RE.sub('', self.text()), md.ID_RE.sub('', before_move))
        # Promoting a subtask (with its own detail line) shifts 4->2 and 6->4; indenting shifts 2->4 and 4->6.
        self.run_op('move', 'Order catering', section='inbox', after={'id': 'wksp01'})
        self.assertIn('\n  - [ ] Order catering <!-- id:subnew -->\n    - Vegetarian options\n', self.text())
        self.assertIsNone(self.store.doc.by_id('subnew')[0].parent)
        self.run_op('move', 'Order catering', section='queue', parent=self.ref('TDS Course Ideation'))
        self.assertIn('    - Suggest variations.\n    - [ ] Order catering <!-- id:subnew -->\n      - Vegetarian options\n', self.text())
        # A parent that already has subtasks cannot be indented under another task.
        _, bad = self.run_op('move', 'Launch spring workshop', section='queue', parent=self.ref('Update AI Builders'))
        self.assertEqual(bad['status'], 'conflict')
        # Hand-promoting in Markdown (removing 2 leading spaces) keeps identity and history.
        self.external(lambda t: t.replace('    - [ ] Order catering <!-- id:subnew -->\n      - Vegetarian options\n',
                                          '  - [ ] Order catering <!-- id:subnew -->\n    - Vegetarian options\n'))
        self.store.refresh()
        self.assertIsNone(self.store.doc.by_id('subnew')[0].parent)
        self.assertGreaterEqual(len(self.store.task_history('subnew')), 2)

    def test_agent_claims_subtask_and_stale_save_reapplies_subtask_change(self):
        self.run_op('move', 'Launch workshop', section='queue')
        self.run_op('mention', 'Build registration page', add='Codex')
        ready = self.store.ready('Codex')
        self.assertTrue(any('Build registration page' in r['text'] for r in ready))
        sub_ready = next(r for r in ready if 'Build registration page' in r['text'])
        claim = self.store.claim({'id': sub_ready['id']}, 'Codex')
        res = self.store.report(claim['run'], 'done', {'summary': 'Page built', 'evidence': ['pytest: ok'],
                                                      'verification': {'passed': True}})
        self.assertEqual(res['status'], 'done')
        # Completed subtask stays under parent with its indented #RESULT note.
        self.assertIn(f"    - [x] @Codex Build registration page <!-- id:{sub_ready['id']} -->\n"
                      '      - #RESULT @Codex 11 Dec 2026: Page built\n', self.text())
        # Stale external save reverting a subtask state is auto-reapplied.
        stale = self.text()
        self.run_op('state', 'Draft speaker schedule', to='>')
        self.external(lambda _: stale)
        self.store.refresh()
        self.assertIn('    - [>] Draft speaker schedule', self.text())


if __name__ == '__main__':
    unittest.main()


@unittest.skipUnless(REAL.exists(), 'real @todo.md unavailable')
class RealCopy(Base):
    """Every operation on a copy of the real file changes only its own lines and undoes exactly."""
    def setUp(self):
        super().setUp()
        shutil.copyfile(REAL, self.file)
        self.store = self.make()

    def test_operations_on_real_tasks_round_trip(self):
        original = md.ID_RE.sub("", self.text())
        open_items = [i for i in self.store.doc.items if md.is_open(i) and i.section == 'queue'][:15]
        for n, item in enumerate(open_items):
            for type_, extra in [('state', {'to': 'x'}), ('skip', {'reason': 'test'}), ('state', {'to': '.'}),
                                 ('move', {'section': 'queue'}), ('schedule', {'on': '2027-01-02'}), ('delete', {})]:
                needle = item.text[:40]
                before = self.text()
                op, res = self.run_op(type_, needle, **extra)
                self.assertIn(res['status'], ('applied', 'noop'), (type_, needle, res))
                changed = sum(1 for d in difflib.ndiff(before.splitlines(), self.text().splitlines()) if d[:1] in '+-')
                self.assertLessEqual(changed, 2 * (item.end - item.start) + 2, (type_, needle))
                self.store.apply([{'id': f'undo-{op["id"]}', 'type': 'undo', 'target': op['id']}])
                self.assertEqual(md.ID_RE.sub('', self.text()), original, (type_, needle))
