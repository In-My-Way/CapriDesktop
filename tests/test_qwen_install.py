"""Qwen3-TTS install: no symlinks anywhere, honest readiness checks, and no running on a broken environment.
No network and no models: Hugging Face is replaced by a fake that writes small files."""
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('capri_voice', Path(__file__).parents[1] / 'scripts/capri_voice.py')
voice = importlib.util.module_from_spec(spec)
spec.loader.exec_module(voice)

REPO = voice.QWEN_TTS_REPOS[('custom', '0.6B')]


def no_symlinks(*_args, **_kwargs):
    raise OSError(1, 'Operation not permitted (simulated exFAT)')


def fake_hub(version='0.34.0', link_big_files=False, calls=None, stop_halfway=False):
    """A huggingface_hub that downloads three files into local_dir, like the real one does."""
    def snapshot_download(repo_id=None, local_dir=None, **kwargs):
        if local_dir is None:
            # The offline "is it in the cache?" lookup: the real library raises when it is not
            raise FileNotFoundError('not in the Hugging Face cache')
        if calls is not None:
            calls.append({'repo_id': repo_id, 'local_dir': local_dir, **kwargs})
        os.makedirs(os.path.join(local_dir, 'speech_tokenizer'), exist_ok=True)
        files = {'config.json': b'{}', 'model.safetensors': b'w' * 4096, 'speech_tokenizer/model.safetensors': b'x' * 2048}
        for rel, data in files.items():
            target = os.path.join(local_dir, *rel.split('/'))
            if stop_halfway and rel != 'config.json':
                os.makedirs(os.path.join(local_dir, '.cache', 'huggingface', 'download'), exist_ok=True)
                with open(target + '.part', 'wb') as f:
                    f.write(data[:10])
                with open(os.path.join(local_dir, '.cache', 'huggingface', 'download', os.path.basename(rel) + '.incomplete'), 'wb') as f:
                    f.write(b'x')
                continue
            if link_big_files and len(data) > 3000:
                blob = os.path.join(local_dir, '.cache', 'blob_' + os.path.basename(rel))
                os.makedirs(os.path.dirname(blob), exist_ok=True)
                with open(blob, 'wb') as f:
                    f.write(data)
                os.symlink(blob, target)
            else:
                with open(target, 'wb') as f:
                    f.write(data)
        return local_dir
    return types.SimpleNamespace(snapshot_download=snapshot_download, __version__=version)


class Sandbox(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = os.path.join(self.tmp.name, 'hub')
        env = patch.dict(os.environ, {'HF_HUB_CACHE': self.cache}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        self.ready_env = {'ready': True, 'reason': '', 'note': '', 'torch': '2.9.0', 'device': 'cuda'}
        report = patch.object(voice, 'qwen_environment_report', lambda: dict(self.ready_env))
        report.start()
        self.addCleanup(report.stop)

    def tree_symlinks(self):
        return [os.path.join(r, n) for r, ds, fs in os.walk(self.cache) for n in ds + fs if os.path.islink(os.path.join(r, n))]


class DownloadTests(Sandbox):
    def test_download_never_creates_a_symlink_and_records_a_manifest(self):
        calls = []
        out = io.StringIO()
        with patch.dict(sys.modules, huggingface_hub=fake_hub(calls=calls)), patch('os.symlink', no_symlinks), patch('sys.stdout', out):
            voice.prepare_qwen('custom', '0.6B')
        folder = voice.qwen_local_dir(REPO)
        self.assertEqual(calls[0]['local_dir'], folder)
        self.assertNotIn('local_dir_use_symlinks', calls[0], 'modern huggingface_hub ignores it and warns')
        self.assertEqual(self.tree_symlinks(), [])
        with open(os.path.join(folder, voice.QWEN_MANIFEST)) as f:
            manifest = json.load(f)
        self.assertEqual(set(manifest['files']), {'config.json', 'model.safetensors', 'speech_tokenizer/model.safetensors'})
        self.assertFalse(os.path.exists(os.path.join(voice.qwen_repo_dir(REPO), voice.QWEN_PENDING_MARK)))
        self.assertEqual(voice.qwen_local_problem(folder), '')
        self.assertEqual(json.loads(out.getvalue().strip().splitlines()[-1])['ready'], True)

    def test_old_huggingface_hub_is_told_not_to_link(self):
        calls = []
        with patch.dict(sys.modules, huggingface_hub=fake_hub(version='0.20.3', calls=calls)), patch('sys.stdout', io.StringIO()):
            voice.prepare_qwen('custom', '0.6B')
        self.assertIs(calls[0]['local_dir_use_symlinks'], False)

    def test_links_an_old_downloader_left_behind_become_real_files(self):
        with patch.dict(sys.modules, huggingface_hub=fake_hub(version='0.20.3', link_big_files=True)), patch('sys.stdout', io.StringIO()):
            voice.prepare_qwen('custom', '0.6B')
        self.assertEqual(self.tree_symlinks(), [])
        self.assertEqual(os.path.getsize(os.path.join(voice.qwen_local_dir(REPO), 'model.safetensors')), 4096)

    def test_a_stopped_download_is_not_ready(self):
        with patch.dict(sys.modules, huggingface_hub=fake_hub(stop_halfway=True)), patch('sys.stdout', io.StringIO()):
            with self.assertRaises(RuntimeError):
                voice.prepare_qwen('custom', '0.6B')
        path, reason = voice.qwen_resolve(REPO)
        self.assertEqual(path, '')
        self.assertNotEqual(reason, '')

    def test_missing_and_truncated_files_are_caught(self):
        with patch.dict(sys.modules, huggingface_hub=fake_hub()), patch('sys.stdout', io.StringIO()):
            voice.prepare_qwen('custom', '0.6B')
        folder = voice.qwen_local_dir(REPO)
        weights = os.path.join(folder, 'model.safetensors')
        with open(weights, 'wb') as f:
            f.write(b'short')
        self.assertIn('model.safetensors is incomplete', voice.qwen_local_problem(folder))
        os.remove(weights)
        self.assertIn('model.safetensors is missing', voice.qwen_local_problem(folder))

    def test_a_complete_download_is_not_repeated(self):
        calls = []
        with patch.dict(sys.modules, huggingface_hub=fake_hub(calls=calls)), patch('sys.stdout', io.StringIO()):
            voice.prepare_qwen('custom', '0.6B')
            voice.prepare_qwen('custom', '0.6B')
        self.assertEqual(len(calls), 1)

    def test_preparing_stops_before_downloading_when_the_environment_is_broken(self):
        self.ready_env.update(ready=False, reason='Python packages incomplete: missing librosa')
        calls = []
        with patch.dict(sys.modules, huggingface_hub=fake_hub(calls=calls)), patch('sys.stdout', io.StringIO()):
            with self.assertRaisesRegex(RuntimeError, 'missing librosa'):
                voice.prepare_qwen('custom', '0.6B')
        self.assertEqual(calls, [])


class LegacyCacheTests(Sandbox):
    def make_legacy_snapshot(self, complete=True):
        repo_dir = voice.qwen_repo_dir(REPO)
        snap = os.path.join(repo_dir, 'snapshots', 'abc123')
        os.makedirs(snap)
        os.makedirs(os.path.join(repo_dir, 'blobs'))
        with open(os.path.join(snap, 'config.json'), 'w') as f:
            f.write('{}')
        if complete:
            with open(os.path.join(snap, 'model.safetensors'), 'wb') as f:
                f.write(b'w' * 100)
        else:
            open(os.path.join(repo_dir, 'blobs', 'deadbeef.incomplete'), 'wb').close()
        return snap

    def hub_returning(self, snap):
        return types.SimpleNamespace(snapshot_download=lambda *a, **k: snap, __version__='0.34.0')

    def test_an_existing_complete_download_in_the_old_layout_keeps_working(self):
        snap = self.make_legacy_snapshot()
        calls = []
        with patch.dict(sys.modules, huggingface_hub=self.hub_returning(snap)):
            self.assertEqual(voice.qwen_resolve(REPO), (snap, ''))
            self.assertEqual(voice.qwen_model_path(REPO), snap)
            with patch('sys.stdout', io.StringIO()):
                voice.prepare_qwen('custom', '0.6B')  # must not download again
        self.assertEqual(calls, [])

    def test_a_half_done_old_download_is_cleaned_up_after_a_good_new_one(self):
        snap = self.make_legacy_snapshot(complete=False)
        hub = fake_hub()
        hub.snapshot_download_old = self.hub_returning(snap).snapshot_download
        # first lookup (offline, legacy) returns the broken snapshot; the real download writes local files
        original = hub.snapshot_download
        hub.snapshot_download = lambda *a, **k: original(*a, **k) if k.get('local_dir') else snap
        with patch.dict(sys.modules, huggingface_hub=hub), patch('sys.stdout', io.StringIO()):
            voice.prepare_qwen('custom', '0.6B')
        self.assertFalse(os.path.exists(os.path.join(voice.qwen_repo_dir(REPO), 'blobs')))
        self.assertTrue(os.path.isdir(voice.qwen_local_dir(REPO)))


class WhisperTests(Sandbox):
    WHISPER = 'Systran/faster-whisper-small'

    def test_a_known_size_is_downloaded_as_plain_files_and_used_by_folder(self):
        calls = []
        with patch.dict(sys.modules, huggingface_hub=fake_hub(calls=calls)), patch('os.symlink', no_symlinks), \
                patch.dict(os.environ, {'HF_HUB_OFFLINE': '0'}), patch('sys.stderr', io.StringIO()):
            path = voice.whisper_source('small')
        self.assertTrue(path.endswith(voice.QWEN_LOCAL_DIRNAME))
        self.assertEqual(calls[0]['repo_id'], self.WHISPER)
        self.assertEqual(self.tree_symlinks(), [])

    def test_the_second_start_does_not_download_again(self):
        calls = []
        with patch.dict(sys.modules, huggingFaceHub=None, huggingface_hub=fake_hub(calls=calls)), patch('sys.stderr', io.StringIO()):
            first = voice.whisper_source('small')
            second = voice.whisper_source('small')
        self.assertEqual(first, second)
        self.assertEqual(len(calls), 1)

    def test_an_unknown_name_is_left_to_faster_whisper(self):
        self.assertEqual(voice.whisper_source('large-v3-turbo'), 'large-v3-turbo')

    def test_on_a_mac_nothing_downloads_unless_the_setup_button_asked(self):
        calls = []
        with patch.dict(sys.modules, huggingface_hub=fake_hub(calls=calls)), patch.object(voice.sys, 'platform', 'darwin'), \
                patch.dict(os.environ, {'CAPRI_WHISPER_DIR': os.path.join(self.tmp.name, 'speech'), 'CAPRI_ALLOW_MODEL_DOWNLOAD': '0'}):
            self.assertEqual(voice.whisper_source('base'), 'base')
            self.assertEqual(calls, [])

    def test_a_failed_plain_download_falls_back_to_the_normal_one(self):
        def boom(**_k):
            raise OSError('network down')
        hub = types.SimpleNamespace(snapshot_download=lambda *a, **k: boom() if k.get('local_dir') else (_ for _ in ()).throw(FileNotFoundError()), __version__='0.34.0')
        with patch.dict(sys.modules, huggingface_hub=hub), patch.dict(os.environ, {'HF_HUB_OFFLINE': '0'}), patch('sys.stderr', io.StringIO()):
            self.assertEqual(voice.whisper_source('small'), 'small')


class EnvironmentTests(unittest.TestCase):
    def test_a_cpu_only_pytorch_on_a_gpu_pc_is_refused(self):
        problem = voice.qwen_accelerator_problem('cpu', 'cuda', '2.9.0+cpu')
        self.assertIn('NVIDIA', problem)
        self.assertIn('2.9.0+cpu', problem)
        self.assertEqual(voice.qwen_accelerator_problem('cuda', 'cuda', '2.9.0+cu128'), '')
        self.assertEqual(voice.qwen_accelerator_problem('mps', 'mps', '2.9.0'), '')

    def test_a_pc_without_a_gpu_is_allowed_to_use_the_cpu(self):
        self.assertEqual(voice.qwen_accelerator_problem('cpu', '', '2.9.0'), '')

    def test_the_cpu_can_be_allowed_on_purpose(self):
        with patch.dict(os.environ, CAPRI_QWEN_ALLOW_CPU='1'):
            self.assertEqual(voice.qwen_accelerator_problem('cpu', 'cuda', '2.9.0'), '')

    def test_missing_and_wrong_packages_are_named(self):
        from importlib import metadata
        declared = ['transformers==4.57.3', 'librosa', 'einops', 'gradio', 'pytest ; extra == "dev"']
        versions = {'transformers': '4.60.0', 'librosa': '0.11.0', 'gradio': '5.0', 'soundfile': '0.13', 'torch': '2.9.0', 'torchaudio': '2.9.0'}

        def version(name):
            if name in versions:
                return versions[name]
            raise metadata.PackageNotFoundError(name)

        with patch.object(metadata, 'requires', lambda _n: declared), patch.object(metadata, 'version', version):
            report = voice.qwen_environment_report()
        self.assertFalse(report['ready'])
        self.assertEqual(report['missing'], ['einops'])
        self.assertTrue(report['wrong'][0].startswith('transformers 4.60.0'))
        self.assertIn('einops', report['reason'])
        self.assertIn('transformers==4.57.3', report['fix'])
        self.assertNotIn('pytest', report['reason'])

    def test_qwen_tts_not_installed(self):
        from importlib import metadata

        def absent(_n):
            raise metadata.PackageNotFoundError('qwen-tts')

        with patch.object(metadata, 'requires', absent):
            report = voice.qwen_environment_report()
        self.assertFalse(report['ready'])
        self.assertEqual(report['missing'], ['qwen-tts'])

    def test_the_worker_refuses_to_load_on_a_broken_environment_and_remembers_it(self):
        state = voice._qwen_state.copy()
        voice._qwen_state.pop('env_problem', None)
        broken = {'ready': False, 'reason': 'Python packages incomplete: missing onnxruntime'}
        calls = []

        def report():
            calls.append(1)
            return broken

        try:
            with patch.object(voice, 'qwen_environment_report', report), patch.dict(os.environ, CAPRI_TTS_WORKER='1'), patch('sys.stderr', io.StringIO()):
                for _ in range(3):
                    with self.assertRaisesRegex(RuntimeError, 'onnxruntime'):
                        voice.load_qwen_tts('custom', '0.6B')
            self.assertEqual(len(calls), 1, 'the check runs once per worker, not once per sentence')
        finally:
            voice._qwen_state.clear()
            voice._qwen_state.update(state)

    def test_the_worker_does_not_crawl_on_the_cpu_of_a_gpu_pc(self):
        torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False),
            backends=types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False)),
            __version__='2.9.0+cpu', float32='fp32',
        )
        qwen = types.SimpleNamespace(Qwen3TTSModel=types.SimpleNamespace(from_pretrained=lambda *a, **k: object()))
        state = voice._qwen_state.copy()
        voice._qwen_state.update(key=None, model=None, device=None, prompt=None, prompt_key=None, env_problem='')
        try:
            with patch.dict(sys.modules, torch=torch, qwen_tts=qwen), patch.dict(os.environ, CAPRI_TTS_WORKER='1'), patch.object(voice, 'qwen_expected_accelerator', lambda: 'cuda'):
                with self.assertRaisesRegex(RuntimeError, 'far too slow'):
                    voice.load_qwen_tts('custom', '0.6B')
        finally:
            voice._qwen_state.clear()
            voice._qwen_state.update(state)


if __name__ == '__main__':
    unittest.main()
