from pathlib import Path
import importlib.util
import json
import re
import shutil
import tempfile
import unittest
import zipfile

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('package_extension',ROOT/'package_extension.py');package=importlib.util.module_from_spec(spec);spec.loader.exec_module(package)

class PackageTests(unittest.TestCase):
    def test_zip_contains_all_assets_and_no_local_service_bridge(self):
        with tempfile.TemporaryDirectory() as folder:
            result=package.build(Path(folder)/'plugin.zip');self.assertTrue(result['verified'])
            with zipfile.ZipFile(result['path']) as archive:
                self.assertEqual(len(archive.namelist()),12);self.assertNotIn('host.js',archive.namelist())
                manifest=json.loads(archive.read('manifest.json'));self.assertEqual(manifest['version'],'1.0.0')
                assets=[manifest['background']['service_worker'],manifest['action']['default_popup']]
                for script in manifest['content_scripts']:assets+=script['js']
                for html in ['console.html','popup.html']:
                    contents=archive.read(html).decode();assets+=re.findall(r'(?:src|href)="([^"?#]+\.(?:js|css))"',contents)
                    self.assertNotRegex(contents,r'<script(?![^>]*\bsrc=)[^>]*>')
                for asset in assets:self.assertIn(asset,archive.namelist())
                for name in archive.namelist():
                    if name.endswith(('.js','.html','.json')):self.assertNotRegex(archive.read(name).decode(),r'127\.0\.0\.1|localhost|8787|host\.js')

    def test_unlisted_data_cannot_enter_zip_and_existing_output_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);shutil.copytree(ROOT/'extension',root/'extension');(root/'extension'/'secret.env').write_text('synthetic-fixture')
            output=root/'plugin.zip';package.build(output,root)
            with zipfile.ZipFile(output) as archive:self.assertNotIn('secret.env',archive.namelist())
            with self.assertRaises(FileExistsError):package.build(output,root)

    def test_original_and_standalone_use_distinct_animation_channels(self):
        for name in ['collector.js','page-clock.js']:
            text=(ROOT/'extension'/name).read_text(encoding='utf-8');self.assertIn('geekbi-standalone-animation',text);self.assertNotIn('temu-geekbi-animation',text)

if __name__=='__main__':unittest.main()
