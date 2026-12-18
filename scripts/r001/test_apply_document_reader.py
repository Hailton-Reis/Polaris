import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from apply_document_reader import PIN, apply

SOURCE = os.environ.get('POLARIS_YOMOTSU_CHECKOUT')
PROJECT = Path(__file__).resolve().parents[2]


@unittest.skipUnless(SOURCE, 'Set POLARIS_YOMOTSU_CHECKOUT to the pinned checkout')
class DocumentOverlayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / 'android'
        subprocess.run(['git', '-C', SOURCE, 'worktree', 'add', '--detach', str(self.root), PIN],
                       check=True, capture_output=True)

    def tearDown(self):
        subprocess.run(['git', '-C', SOURCE, 'worktree', 'remove', '--force', str(self.root)],
                       check=True, capture_output=True)
        self.temp.cleanup()

    def verify_sandbox_removed(self):
        import xml.etree.ElementTree as ET
        android_name = '{http://schemas.android.com/apk/res/android}name'
        for variant in ('main', 'debug'):
            manifest = ET.parse(self.root / f'app/src/{variant}/AndroidManifest.xml').getroot()
            for node in manifest.iter():
                self.assertNotIn('sandbox', node.get(android_name, '').lower())
        self.assertFalse((self.root / 'app/src/main/java/eu/kanade/tachiyomi/extension/sandbox').exists())
        self.assertFalse((self.root / 'app/src/androidTest/assets/polaris-sandbox/fixture.apk').exists())
        for variant in ('main', 'debug'):
            for source in (self.root / f'app/src/{variant}').rglob('*.kt'):
                self.assertNotIn('extension.sandbox.', source.read_text(), str(source))
        # The independent OCR worker and language tests must survive this removal.
        self.assertTrue((self.root / 'app/src/androidTest/java/eu/kanade/translation/AutomaticLanguageAndroidTest.kt').exists())
        app = (self.root / 'app/src/main/java/eu/kanade/tachiyomi/App.kt').read_text()
        self.assertIn('DbnetProcess.isWorker(this)', app)

    def verify_generated_icons(self):
        provenance = json.loads((PROJECT / 'design/polaris-grimoires/20261111/provenance.json').read_text())
        for icon in provenance['files']:
            original = PROJECT / icon['source']
            resource = self.root / icon['resource']
            self.assertEqual(hashlib.sha256(original.read_bytes()).hexdigest(), icon['source_sha256'])
            self.assertEqual(hashlib.sha256(resource.read_bytes()).hexdigest(), icon['resource_sha256'])
            self.assertEqual(resource.stat().st_size, icon['resource_bytes'])
            self.assertFalse(resource.with_suffix('.xml').exists())

    def test_full_stack_application_and_idempotence(self):
        self.assertEqual(apply(self.root)['status'], 'APPLIED')
        subprocess.run(['git', '-C', str(self.root), 'add', '-N', '.'], check=True)
        first = subprocess.check_output(['git', '-C', str(self.root), 'diff', '--binary'])
        self.assertEqual(apply(self.root)['status'], 'ALREADY_APPLIED')
        self.assertEqual(subprocess.check_output(['git', '-C', str(self.root), 'diff', '--binary']), first)
        subprocess.run(['git', '-C', str(self.root), 'diff', '--check'], check=True)
        self.assertFalse((self.root / 'data/src/main/sqldelight/tachiyomi/migrations/15.sqm').exists())
        about = self.root / 'app/src/main/java/eu/kanade/presentation/more/settings/screen/about/AboutScreen.kt'
        packaging = runpy.run_path(str(PROJECT / 'scripts/beta/package_internal_beta.py'))
        self.assertIn(f'POLARIS_READER_REVISION = "{packaging["REVISION"]}"', about.read_text())
        gradle = (self.root / 'app/build.gradle.kts').read_text()
        self.assertIn(f'versionName = "{packaging["VERSION"]}"', gradle)
        self.assertIn(f'versionCode = {packaging["VERSION_CODE"]}', gradle)
        self.verify_sandbox_removed()
        self.verify_generated_icons()
        self.assertTrue((self.root / 'app/src/main/java/eu/kanade/tachiyomi/source/selection/UnifiedWorkSearch.kt').exists())
        self.assertTrue((self.root / 'domain/src/main/java/tachiyomi/domain/manga/model/LibraryWork.kt').exists())
        self.assertTrue((self.root / 'domain/src/main/java/tachiyomi/domain/chapter/model/ChapterNumbering.kt').exists())
        self.assertTrue((self.root / 'app/src/main/java/eu/kanade/domain/ui/model/LauncherIconRewards.kt').exists())
        self.assertTrue((self.root / 'app/src/androidTest/java/eu/kanade/tachiyomi/polaris/LibraryConsolidationAndroidTest.kt').exists())
        self.assertFalse((self.root / 'app/src/main/java/eu/kanade/tachiyomi/data/profile/YomotsuLevelManager.kt').exists())
        self.assertFalse((self.root / 'app/src/main/res/drawable-nodpi/ic_yomotsu_logo.png').exists())
        self.assertTrue((self.root / 'app/src/main/java/eu/kanade/tachiyomi/ui/documents/DocumentOrganization.kt').exists())

    def test_drift_is_rejected_without_partial_application(self):
        path = self.root / 'source-local/src/main/kotlin/tachiyomi/source/local/io/Format.kt'
        text = path.read_text().replace('data class Epub', 'data class CustomEpub')
        path.write_text(text)
        with self.assertRaisesRegex(ValueError, 'source differs'):
            apply(self.root)
        self.assertEqual(path.read_text(), text)
        self.assertFalse((self.root / 'app/src/main/java/eu/kanade/tachiyomi/ui/documents/DocumentSearch.kt').exists())

    def test_crlf_stack(self):
        with patch.dict(os.environ, {
            'GIT_CONFIG_COUNT': '1',
            'GIT_CONFIG_KEY_0': 'core.autocrlf',
            'GIT_CONFIG_VALUE_0': 'true',
        }):
            subprocess.run(['git', '-C', str(self.root), 'checkout-index', '--all', '--force'],
                           check=True, capture_output=True)
            self.assertEqual(apply(self.root)['status'], 'APPLIED')
            self.assertEqual(apply(self.root)['status'], 'ALREADY_APPLIED')
        self.verify_sandbox_removed()
        self.verify_generated_icons()

    def test_migration_gate(self):
        (self.root / 'data/src/main/sqldelight/tachiyomi/migrations/15.sqm').write_text('-- gate fixture\n')
        with self.assertRaisesRegex(ValueError, 'Migration15'):
            apply(self.root)
