"""Tests for the shared browser-device registry."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import acv  # noqa: E402


class DeviceStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / 'state.sqlite'
        self.store = acv.DeviceStore(self.path)
        self.device_id = '8b2f38c0-4661-49c4-a8f1-10ecfded48ac'

    def tearDown(self):
        self.temp.cleanup()

    def test_sync_updates_seen_metadata_without_renaming(self):
        first = self.store.seen(self.device_id, 'stale name', 'Android Browser', 100)
        self.assertIsNone(first['name'])
        self.assertEqual(first['first_seen'], 100)
        self.assertEqual(first['last_seen'], 100)

        named = self.store.set_name(self.device_id, 'Kitchen phone', 'Android Browser', 110)
        seen = self.store.seen(self.device_id, 'old laptop name', 'Android Browser v2', 90)

        self.assertEqual(named['name'], 'Kitchen phone')
        self.assertEqual(seen['name'], 'Kitchen phone')
        self.assertEqual(seen['first_seen'], 100)
        self.assertEqual(seen['last_seen'], 110)
        self.assertEqual(seen['user_agent'], 'Android Browser v2')
        self.assertEqual(acv.DeviceStore(self.path).get(self.device_id), seen)

    def test_set_name_validates_short_display_names_and_identity(self):
        for name in ('', '   ', 'x' * 33, 'name\nname'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.store.set_name(self.device_id, name, '', 100)
        with self.assertRaises(ValueError):
            self.store.set_name('legacy-id', 'Phone', '', 100)


if __name__ == '__main__':
    unittest.main()
