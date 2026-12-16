"""Offline installer regression tests with disposable model stores."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / 'scripts/setup-resources.py'
spec = importlib.util.spec_from_file_location('worker_resources', script)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class ModelCleanup(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.resources = self.root / 'Resources'
        self.old = self.write('Whisper/ggml-base.en.bin', b'old checkpoint')
        self.retired_whisper = self.write('Whisper/' + setup.WHISPER_FILENAME, b'whisper.cpp checkpoint')
        self.lut = self.write('LUT/sony-s709.cube', b'optional')
        self.notes = self.write('YAMNet/0/notes', b'keep')
        self.old_sound = self.write('YAMNet/0/saved_model.pb', b'old graph')
        self.retired_sound = self.write('YAMNet/1/saved_model.pb', b'retired graph')
        self.store = self.resources / 'Ollama'
        self.store.mkdir()
        self.env = patch.dict(os.environ, {'HOME': str(self.root)})
        self.env.start()
        self.addCleanup(self.env.stop)

    def write(self, name, data):
        path = self.resources / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(data)
        return path

    def manifest(self, model, weights):
        layers = []
        for role, data in [('config', b'{"model_format":"gguf","model_family":"test"}'), ('model', weights)]:
            digest = hashlib.sha256(data).hexdigest()
            self.write('Ollama/blobs/sha256-' + digest, data)
            layers.append({'digest': 'sha256:' + digest, 'size': len(data),
                           'mediaType': 'application/vnd.ollama.image.' + role})
        return self.write('Ollama/manifests/registry.ollama.ai/library/' + model.replace(':', '/'),
                          json.dumps({'schemaVersion': 2, 'mediaType':'application/vnd.docker.distribution.manifest.v2+json',
                                      'config': layers[0], 'layers': layers[1:]}).encode())

    def run_installer(self, which='worker'):
        # Stand in for the pinned WhisperX environment and downloads. Ollama uses real digests and manifests.
        with patch.object(setup, 'install_whisperx'), \
             patch.object(sys, 'argv', [str(script), which, '--destination', str(self.resources)]):
            setup.main()

    def test_failure_and_individual_install_preserve_old_models(self):
        self.run_installer('whisperx')
        with patch.object(setup, 'install_ollama_model', side_effect=ValueError('bad checksum')):
            with self.assertRaisesRegex(ValueError, 'bad checksum'):
                self.run_installer()
        self.assertTrue(self.old.exists())
        self.assertTrue(self.retired_whisper.exists())
        self.assertTrue(self.old_sound.exists())
        self.assertTrue(self.retired_sound.exists())

    def test_linked_storage_preserved(self):
        outside = self.root / 'elsewhere'
        outside.mkdir()
        (outside / 'saved_model.pb').write_bytes(b'keep')
        (self.resources / 'YAMNet/2').symlink_to(outside, target_is_directory=True)
        setup.prune_worker_models(self.resources)
        self.assertEqual((outside / 'saved_model.pb').read_bytes(), b'keep')

    def test_ollama_manifest_links_allow_cleanup(self):
        manifest = self.manifest('qwen3:4b-instruct', b'weights')
        blob = self.write('Ollama/blobs/sha256-' + hashlib.sha256(manifest.read_bytes()).hexdigest(), manifest.read_bytes())
        link = self.store / 'manifests-v2/ollama.com/library/qwen3/4b-instruct'
        link.parent.mkdir(parents=True)
        link.symlink_to(os.path.relpath(blob, link.parent))
        setup.prune_worker_models(self.resources)
        self.assertFalse(self.retired_whisper.exists(), 'Ollama manifest links do not block cleanup')
        self.assertTrue(blob.is_file())

    def test_ollama_links_outside_blobs_preserved(self):
        outside = self.root / 'elsewhere'
        outside.mkdir()
        (outside / 'manifest').write_bytes(b'{}')
        link = self.store / 'manifests-v2/ollama.com/library/qwen3/4b-instruct'
        link.parent.mkdir(parents=True)
        link.symlink_to(outside / 'manifest')
        setup.prune_worker_models(self.resources)
        self.assertTrue(self.retired_whisper.exists(), 'A link out of the store still blocks cleanup')

    @unittest.skipUnless(shutil.which('ollama'), 'Ollama CLI required for private store integration')
    def test_full_install_removes_obsolete_models_and_keeps_shared_layers(self):
        current = [self.manifest(model, b'shared') for model, kind in setup.worker_models.items() if kind == 'Ollama']
        alias = self.manifest('old-text:latest', b'shared')
        obsolete = self.manifest('old-vision:4b', b'obsolete weights')
        obsolete_blob = self.store / 'blobs' / ('sha256-' + hashlib.sha256(b'obsolete weights').hexdigest())
        other_store = self.root / '.ollama/models/blobs'
        other_store.mkdir(parents=True)
        other_blob = other_store / obsolete_blob.name
        other_blob.write_bytes(b'personal')
        self.run_installer()
        self.run_installer()  # verifies both retained Ollama models again
        for path in [self.old, self.retired_whisper, self.old_sound, self.retired_sound, alias, obsolete, obsolete_blob]:
            self.assertFalse(path.exists(), path)
        for path in [self.lut, self.notes, *current]:
            self.assertTrue(path.is_file(), path)
        self.assertEqual(other_blob.read_bytes(), b'personal')
        self.assertFalse((self.resources / 'YAMNet/1').exists(), 'The retired sound model folder is removed')

    def test_whisperx_requires_uv_and_marks_an_unfinished_install(self):
        record = self.write('WhisperX/installed.json', b'{"recipe": "whisperx-small.en-v1"}')
        with patch.object(setup.shutil, 'which', return_value=None):
            with self.assertRaisesRegex(SystemExit, 'brew install uv'):
                setup.install_whisperx(self.resources / 'WhisperX')
        self.assertTrue(record.exists(), 'Nothing changes without uv')
        with patch.object(setup.shutil, 'which', return_value='/usr/bin/false'), \
             patch.object(setup.subprocess, 'run', side_effect=setup.subprocess.CalledProcessError(1, 'uv')):
            with self.assertRaises(setup.subprocess.CalledProcessError):
                setup.install_whisperx(self.resources / 'WhisperX')
        self.assertFalse(record.exists(), 'An interrupted install reads as missing')

    def test_whisperx_environment_is_not_a_model_store(self):
        python = self.resources / 'WhisperX/python/cpython/bin/python3.12'
        python.parent.mkdir(parents=True)
        python.write_bytes(b'')
        (self.resources / 'WhisperX/venv/bin').mkdir(parents=True)
        (self.resources / 'WhisperX/venv/bin/python').symlink_to(python)
        setup.prune_worker_models(self.resources)
        self.assertFalse(self.old.exists(), 'The environment link does not block model cleanup')
        self.assertFalse(self.retired_whisper.exists())
        self.assertFalse((self.resources / 'Whisper').exists())
        self.assertTrue(python.exists())

    def test_retired_sound_model_removed_without_touching_unknown_files(self):
        setup.prune_worker_models(self.resources)
        self.assertFalse(self.retired_sound.exists())
        self.assertFalse(self.old_sound.exists())
        self.assertFalse((self.resources / 'YAMNet/1').exists())
        self.assertEqual(self.notes.read_bytes(), b'keep')
        setup.prune_worker_models(self.resources)  # a second run finds nothing left to remove


if __name__ == '__main__':
    unittest.main()
