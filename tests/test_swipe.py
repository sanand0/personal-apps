import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from swipe_calibration import report
from swipe_store import JournalError, SwipeStore, encoded, parse_deck


class SwipeTest(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name) / 'swipe'
        self.root.mkdir()
        self.file = self.root / 'pending.jsonl'
        self.cache = self.root.parent / 'last-deck.json'
        self.store = SwipeStore(self.root, self.cache)
        self.card = self.write_deck()

    def write_deck(self, question='Which?', **fields):
        row = dict(id='test-card', question=question, a='First', b='Second', **fields)
        temp = self.file.with_suffix('.tmp')
        temp.write_bytes(encoded(row) + b'\n')
        temp.replace(self.file)
        return self.store.deck()['cards'][0]

    def event(self, id='evt-1', device='phone', seen=0, op='vote', **fields):
        event = {'id': id, 'device': device, 'seen': seen, 'op': op, 'snapshot': self.card,
                 'rev': self.card['rev'], 'time': '2026-12-08T09:42:00+08:00'}
        return event | ({'option': 'b'} if op == 'vote' else {}) | fields

    def test_links_missing_from_home_are_marked_without_changing_the_revision(self):
        home = self.root.parent / 'home'
        (home / 'Documents').mkdir(parents=True)
        (home / 'Documents' / 'here now.md').write_text('x')
        self.store = SwipeStore(self.root, self.cache, home=home)
        plain = self.write_deck(sources=['~/Documents/here now.md#L2'])
        self.assertNotIn('missing', plain)
        card = self.write_deck(sources=['~/Documents/here now.md#L2', '~/code/only-on-graphene.md', 'https://example.org/'],
                               context='See [notes](</~/r2/x%20y.json>) and [web](https://example.org/a) and [up](~/../etc/passwd).')
        self.assertEqual(card['missing'], ['/~/code/only-on-graphene.md', '/~/r2/x y.json'])
        self.assertEqual(self.store.event(self.event(snapshot=card, rev=card['rev']))['snapshot'].get('missing'), None)
        (home / 'code').mkdir()
        (home / 'code' / 'only-on-graphene.md').write_text('x')
        self.assertEqual(self.store.deck()['cards'][0]['missing'], ['/~/r2/x y.json'])

    def test_deck_revision_and_last_good_across_restart(self):
        original = self.card
        self.assertEqual(original['rev'], self.write_deck(category='Reordered')['rev'])
        changed = self.write_deck(question='Which next?')
        self.assertNotEqual(original['rev'], changed['rev'])
        self.file.write_bytes(b'{')
        self.assertIn('incomplete', self.store.deck()['warning'])
        self.assertEqual(SwipeStore(self.root, self.cache).deck()['cards'], [changed])
        self.file.write_bytes(b'{bad}\n')
        self.assertIn('line 1', self.store.deck()['warning'])
        duplicate = encoded(original) + b'\n'
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            parse_deck(duplicate + duplicate)
        self.write_deck(question='Which next?')
        (self.root / 'pending (Laptop conflicted copy 2026-12-08).jsonl').touch()
        self.assertIn('conflicted', self.store.deck()['warning'])
        self.assertEqual(self.store.deck()['cards'], [changed])

    def test_durable_idempotent_and_targeted_undo(self):
        vote = self.event()
        note = self.event('evt-2', op='comment', comment='Comment only')
        skip = self.event('evt-3', op='skip')
        undo = self.event('evt-4', op='undo', target='evt-1')
        result = self.store.sync(0, [vote, note, skip, undo])
        self.assertEqual(result['ack'], ['evt-1', 'evt-2', 'evt-3', 'evt-4'])
        self.assertEqual(result['events'][0]['answer'], 'Second')
        self.assertEqual(result['events'][1]['comment'], 'Comment only')
        reopened = SwipeStore(self.root, self.cache)
        self.assertEqual(reopened.sync(4, [vote])['ack'], ['evt-1'])
        self.assertEqual(reopened.sync(4)['events'], [])
        with self.assertRaisesRegex(ValueError, 'different'):
            reopened.sync(4, [vote | {'option': 'a'}])
        with self.assertRaisesRegex(ValueError, 'target'):
            reopened.sync(4, [undo | {'id': 'evt-5', 'device': 'laptop'}])

    def test_named_browser_does_not_change_event_identity(self):
        identity = {'browser_device_id': 'bf5effc9-78e4-46ab-8487-359101b380ad'}
        vote = self.event()
        first = self.store.sync(0, [vote], device_name='Reading tablet', **identity)['events'][0]
        self.assertEqual((first['device'], first['device_name']), ('phone', 'Reading tablet'))
        self.assertEqual(first['browser_device_id'], identity['browser_device_id'])

        reopened = SwipeStore(self.root, self.cache)
        retry = reopened.sync(0, [vote], device_name='Kitchen tablet', **identity)
        self.assertEqual(retry['ack'], ['evt-1'])
        self.assertEqual(retry['events'], [first])
        undo = self.event('evt-2', seen=1, op='undo', target='evt-1')
        next_event = reopened.sync(1, [undo], device_name='Kitchen tablet', **identity)['events'][0]
        self.assertEqual((next_event['target'], next_event['device_name']), ('evt-1', 'Kitchen tablet'))

    def test_prediction_rides_in_the_snapshot_without_changing_the_revision(self):
        guess = {'option': 'a', 'confidence': 0.7, 'reason': 'You pick the quicker win.'}
        card = self.write_deck(prediction=guess)
        self.assertEqual(card['prediction'], guess)
        self.assertEqual(card['rev'], self.card['rev'])
        vote = self.store.sync(0, [self.event(snapshot=card, rev=card['rev'])])['events'][0]
        self.assertEqual(vote['snapshot']['prediction'], guess)
        self.assertEqual(SwipeStore(self.root, self.cache).sync(0)['events'], [vote])
        for bad in [guess | {'option': 'c'}, guess | {'confidence': 0}, guess | {'confidence': True},
                    guess | {'reason': ' '}, {'option': 'a', 'confidence': 0.7}, guess | {'extra': 1}]:
            with self.assertRaisesRegex(ValueError, 'prediction|text'):
                parse_deck(encoded(dict(id='x', question='Q', a='A', b='B', prediction=bad)) + b'\n')

    def test_calibration_scores_first_votes_from_the_journal(self):
        guess = {'option': 'a', 'confidence': 0.8, 'reason': 'Quicker win'}
        card = self.write_deck(prediction=guess, category='Work', tags=['unblock: article', 'todo:t1'])
        at = lambda minute: f'2026-12-08T09:{minute:02}:00+08:00'
        self.store.sync(0, [self.event('mistap', snapshot=card, rev=card['rev'], option='a', time=at(1)),
                            self.event('undo', op='undo', target='mistap', snapshot=card, rev=card['rev'], time=at(2)),
                            self.event('first', snapshot=card, rev=card['rev'], time=at(3)),
                            self.event('changed', snapshot=card, rev=card['rev'], option='a', time=at(4)),
                            self.event('why', op='comment', comment='Wanted depth', snapshot=card, rev=card['rev'], time=at(5))])
        result = report(self.root, misses=5)
        self.assertEqual((result['count'], result['hits'], result['expected'], result['brier']), (1, 0, 0.8, 0.64))
        self.assertEqual(result['by_purpose'][0]['group'], 'unblock')
        self.assertEqual(result['by_confidence'][0]['group'], '80%+')
        miss, = result['recent_misses']
        self.assertEqual((miss['predicted'], miss['chose'], miss['comment']), ('First', 'Second', 'Wanted depth'))

    def test_preserve_concurrent_answers_against_old_revision(self):
        self.write_deck(question='Revised after both went offline?')
        phone = self.event(option='a')
        laptop = self.event('evt-2', device='laptop', option='b')
        with ThreadPoolExecutor() as pool:
            results = list(pool.map(lambda vote: self.store.sync(0, [vote]), [phone, laptop]))
        self.assertEqual(len(results), 2)
        result = self.store.sync(0)
        self.assertEqual(result['cursor'], 2)
        self.assertEqual({event['answer'] for event in result['events']}, {'First', 'Second'})
        self.assertEqual({event['rev'] for event in result['events']}, {self.card['rev']})

    def test_archive_unarchive_and_undecide_survive_restart(self):
        operations = [self.event(), self.event('flag', op='flag'), self.event('unflag', op='unflag'),
                      self.event('archive', op='archive'),
                      self.event('restore', op='unarchive'), self.event('clear', op='undecide'),
                      self.event('undo-clear', op='undo', target='clear')]
        reply = self.store.sync(0, operations)
        self.assertEqual([row['op'] for row in reply['events']],
                         ['vote', 'flag', 'unflag', 'archive', 'unarchive', 'undecide', 'undo'])
        restarted = SwipeStore(self.root, self.cache)
        self.assertEqual(restarted.sync(7, operations)['ack'], [event['id'] for event in operations])
        self.assertEqual(restarted.sync(0)['events'], reply['events'])

    def test_deleting_middle_row_resets_same_cursor_without_renumbering(self):
        old = self.store.sync(0, [self.event('keep-1'), self.event('delete'), self.event('keep-3')])
        path, = self.root.glob('decisions-*.jsonl')
        kept = [old['events'][0], old['events'][2]]
        path.write_bytes(b''.join(encoded(row) + b'\n' for row in kept))
        offline = self.event('offline', device='laptop', seen=3, basis=old['head'])
        reset = self.store.sync(old['cursor'], [offline], head=old['head'])
        self.assertTrue(reset['reset'])
        self.assertEqual(reset['events'][:2], kept)
        self.assertEqual([row['seq'] for row in reset['events']], [1, 3, 4])
        self.assertEqual(reset['events'][-1]['seen'], 0)
        self.assertEqual(reset['ack'], ['offline'])
        reopened = SwipeStore(self.root, self.cache)
        retry = reopened.sync(reset['cursor'], [offline], head=reset['head'])
        self.assertEqual(retry['events'], [])
        self.assertEqual(retry['ack'], ['offline'])
        self.assertFalse(retry['reset'])

    def test_clear_and_refill_with_same_sequence_and_missing_undo_target(self):
        old = self.store.sync(0, [self.event('cleared')])
        path, = self.root.glob('decisions-*.jsonl')
        path.write_bytes(b'')
        self.assertTrue(self.store.sync(1)['reset'])
        self.assertEqual(self.store.sync(1, head=old['head'])['cursor'], 0)
        self.store.sync(0, [self.event('replacement', device='laptop')])
        undo = self.event('offline-undo', seen=1, basis=old['head'], op='undo', target='cleared')
        reset = self.store.sync(1, [undo], head=old['head'])
        self.assertTrue(reset['reset'])
        self.assertEqual([row['id'] for row in reset['events']], ['replacement', 'offline-undo'])
        self.assertTrue(reset['events'][-1]['orphaned'])
        self.assertEqual(reset['ack'], ['offline-undo'])

    def test_valid_last_line_without_newline_is_kept(self):
        old = self.store.sync(0, [self.event('keep')])
        path, = self.root.glob('decisions-*.jsonl')
        path.write_bytes(path.read_bytes().rstrip(b'\n'))
        reply = self.store.sync(old['cursor'], [self.event('next')], head=old['head'])
        self.assertFalse(reply['reset'])
        self.assertEqual(len(path.read_bytes().splitlines()), 2)
        self.assertEqual(self.store.sync(0)['events'][0]['id'], 'keep')
        self.assertFalse(list(self.root.glob('*.partial')))

    def test_interrupted_tail_and_corrupt_complete_line(self):
        self.store.sync(0, [self.event()])
        path, = self.root.glob('decisions-*.jsonl')
        with path.open('ab') as stream:
            stream.write(b'{"id":"unfinished')
        reopened = SwipeStore(self.root, self.cache)
        self.assertEqual(reopened.sync(1, [self.event('evt-2')])['cursor'], 2)
        quarantined, = path.parent.glob('*.partial')
        self.assertEqual(quarantined.read_bytes(), b'{"id":"unfinished')
        with path.open('ab') as stream:
            stream.write(b'invalid\n')
        with self.assertRaisesRegex(JournalError, 'Invalid history'):
            reopened.sync(0)

    def test_decision_conflict_and_media_version(self):
        media = self.root / 'media'
        media.mkdir()
        image = media / 'one.png'
        image.write_bytes(b'png-first')
        first = self.write_deck(media=['one.png'])
        self.assertEqual(self.store.media('one.png', first['mediaRevs']['one.png']), (b'png-first', 'image/png'))
        image.write_bytes(b'png-changed')
        self.assertNotEqual(self.store.deck()['cards'][0]['rev'], first['rev'])
        with self.assertRaisesRegex(ValueError, 'changed'):
            self.store.media('one.png', first['mediaRevs']['one.png'])
        (self.root / 'decisions-2026-12 (a conflicted copy).jsonl').touch()
        with self.assertRaisesRegex(JournalError, 'conflicted'):
            self.store.sync(0)


if __name__ == '__main__':
    unittest.main()
