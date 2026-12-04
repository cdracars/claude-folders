"""Behavior checks for offline multipart backup and restore."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile
import package as backup


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / 'source'
        self.source.mkdir()
        self.store = self.root / 'store'
        self.manifest = self.source / 'manifest.json'
        self.body = {'version': '1.0', 'created_at': '2026-11-14T02:12:58+00:00', 'total_files': 2,
                     'data_files': [{'filename': 'conversations-000.zip'}, {'filename': 'projects-000.zip'}]}
        self.manifest.write_text(json.dumps(self.body), encoding='utf-8')
        for name, filename, content in [('conversations-000.zip', 'conversations.json', '[{"uuid":"synthetic"}]'),
                                        ('projects-000.zip', 'projects/synthetic.json', '{"docs":["Original project document"]}')]:
            with zipfile.ZipFile(self.source / name, 'w') as archive:
                archive.writestr(filename, content)

    def capture(self):
        return backup.capture(self.manifest, self.source, self.store)

    def test_capture_retry_and_independent_restore(self):
        first = self.capture()
        receipt = self.store / 'packages' / (first['packageId'] + '.json')
        original = receipt.read_bytes()
        second = self.capture()
        self.assertEqual(first, second)
        self.assertEqual(receipt.read_bytes(), original)
        restored = backup.restore(self.store, first['packageId'], self.root / 'restored')
        self.assertEqual(restored['state'], 'restored')
        self.assertEqual(restored['files'], 2)
        self.assertFalse(restored['freshCollection'])
        self.assertEqual(restored['providerCreatedAt'], self.body['created_at'])
        for name in ['conversations-000.zip', 'projects-000.zip']:
            self.assertEqual((self.source / name).read_bytes(), (self.root / 'restored/originals' / name).read_bytes())
        with self.assertRaises(FileExistsError):
            backup.restore(self.store, first['packageId'], self.root / 'restored')

    def test_missing_part_cannot_commit(self):
        (self.source / 'projects-000.zip').unlink()
        with self.assertRaises(ValueError):
            self.capture()
        self.assertFalse(list(self.store.glob('packages/*.json')))

    def test_manifest_count_and_duplicate_parts_rejected(self):
        for files in [[{'filename': 'conversations-000.zip'}], [{'filename': 'conversations-000.zip'}] * 2]:
            self.manifest.write_text(json.dumps({**self.body, 'data_files': files}), encoding='utf-8')
            with self.assertRaises(ValueError):
                self.capture()

    def test_unsafe_members_rejected(self):
        for name in ['../escape', '/absolute', 'C:/absolute', 'a\\escape']:
            part = self.source / 'projects-000.zip'
            with zipfile.ZipFile(part, 'w') as archive:
                archive.writestr(name.replace('\\', '/'), 'untrusted')
            if '\\' in name:
                part.write_bytes(part.read_bytes().replace(name.replace('\\', '/').encode(), name.encode()))
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.capture()
        self.assertFalse((self.root / 'escape').exists())

    def test_injected_interruption_leaves_no_receipt_then_resumes(self):
        original_put = backup.put
        calls = 0

        def interrupt(root, source):
            nonlocal calls
            calls += 1
            if calls == 3:
                raise OSError('synthetic interruption')
            return original_put(root, source)

        with patch.object(backup, 'put', interrupt), self.assertRaises(OSError):
            self.capture()
        self.assertFalse(list(self.store.glob('packages/*.json')))
        self.assertEqual(self.capture()['parts'], 2)

    def test_corrupted_object_blocks_verify_and_restore(self):
        result = self.capture()
        receipt = json.loads((self.store / 'packages' / (result['packageId'] + '.json')).read_text())
        (self.store / 'objects' / receipt['parts'][0]['sha256']).write_bytes(b'corrupt')
        with self.assertRaises(ValueError):
            backup.verify(self.store, result['packageId'])
        with self.assertRaises(ValueError):
            backup.restore(self.store, result['packageId'], self.root / 'restored')
        self.assertFalse((self.root / 'restored').exists())

    def test_corrupt_crc_blocks_capture(self):
        part = self.source / 'projects-000.zip'
        data = part.read_bytes().replace(b'Original project document', b'Corruptedproject document')
        part.write_bytes(data)
        with self.assertRaises(zipfile.BadZipFile):
            self.capture()

    def test_private_store_refuses_git_checkout(self):
        self.store.mkdir()
        (self.store / '.git').write_text('gitdir: private', encoding='utf-8')
        with self.assertRaises(ValueError):
            self.capture()


if __name__ == '__main__':
    unittest.main()
