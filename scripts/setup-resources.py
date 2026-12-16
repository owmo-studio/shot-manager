"""Install Shot Manager Worker models and optional camera resources."""
import sys


def check_python():
    try:
        if sys.version_info < (3, 9):
            raise RuntimeError('Python 3.9 or newer is required')
        import ctypes
        import hashlib
        ctypes.sizeof(ctypes.c_void_p)
        hashlib.sha256(b'').digest()
    except (ImportError, OSError, ValueError, RuntimeError, AttributeError) as error:
        raise SystemExit(f'Worker Python check failed for {sys.executable}: {error}. '
                         'Select a working python3 or install one with brew install python.')


if sys.argv[1:] == ['--check-python']:
    check_python()
    print(sys.executable)
    sys.exit(0)

import argparse
from contextlib import contextmanager
import errno
import fcntl
import io
import json
import re
import time
import os
import shutil
import subprocess
from pathlib import Path
from tempfile import NamedTemporaryFile
import urllib.parse
import urllib.request
import zipfile

def sha256(path):
    import hashlib
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


# whisper.cpp small.en transcribed dialogue before 0.15. Its model is now obsolete and setup removes it.
WHISPER_FILENAME = 'ggml-small.en.bin'

# WhisperX: faster-whisper small.en recognition with wav2vec2 forced alignment for word start and end times.
# Setup gives it its own pinned Python and packages inside the Resources folder, so the Worker never depends on
# the Mac's own Python. Changing a pin below or in whisperx-requirements.txt needs a new WHISPERX_RECIPE.
WHISPERX_RECIPE = 'whisperx-small.en-v1'
WHISPERX_PYTHON = '3.12.16'
WHISPERX_REQUIREMENTS = Path(__file__).resolve().with_name('whisperx-requirements.txt')
WHISPERX_MODEL_FILES = {
    'faster-whisper-small.en': ('https://huggingface.co/Systran/faster-whisper-small.en/resolve/d1d751a5f8271d482d14ca55d9e2deeebbae577f/', {
        'config.json': '666a9605530ac1f61fa8177f3702b4dacec9966749e42610839fcc32661d5fae',
        'model.bin': '62b2a45b05ee59acb4a5341b33ee35e041395d378d418a18acfe4c9e768ee37a',
        'tokenizer.json': '929c5252409436dce1b38a75d1abbcb5e132d170d8e324e4e04ed915fa2d22df',
        'vocabulary.txt': 'ff77588746d3a2595d32ab5b69ffd7b95ce2441ac57533cb66fc3eb575a115cf',
    }),
    # torchaudio's WAV2VEC2_ASR_BASE_960H bundle, which WhisperX uses to align English.
    'torch': ('https://download.pytorch.org/torchaudio/models/', {
        'wav2vec2_fairseq_base_ls960_asr_ls960.pth': '488fd4f16de84438ffc945334278c1b9fb9b7159a806c1080b16111a958c945d',
    }),
}


def install_verified(url, target, expected):
    if target.exists() or target.is_symlink():
        if target.is_file() and not target.is_symlink() and sha256(target) == expected:
            print(f'  Verified {target.name}')
            return
        raise SystemExit(f'Unexpected file at {target}. Move it aside before installing.')
    target.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=target.parent) as temporary:
        print(f'  Downloading {target.name} from {urllib.parse.urlsplit(url).hostname}')
        subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--progress-bar', '--output', temporary.name, url], check=True)
        print(f'  Verifying {target.name}')
        if sha256(Path(temporary.name)) != expected:
            raise SystemExit(f'Checksum verification failed for {url}.')
        try:
            os.link(temporary.name, target)
        except FileExistsError:
            if not target.is_file() or sha256(target) != expected:
                raise SystemExit(f'Another file appeared at {target} during setup.')


def install_whisperx(folder):
    if folder.is_symlink():
        raise SystemExit(f'{folder} is a link. Move it aside before installing WhisperX.')
    python_home = folder / 'python'
    venv = folder / 'venv'
    configuration = venv / 'pyvenv.cfg'
    if (venv.exists() or venv.is_symlink()) and not configuration.is_file():
        raise SystemExit(f'Unexpected item at {venv}. Move it aside before installing WhisperX.')
    uv = shutil.which('uv')
    if not uv:
        raise SystemExit('Install uv with brew install uv, then run setup again.')
    folder.mkdir(parents=True, exist_ok=True)
    record = folder / 'installed.json'
    # The record marks a finished install. Remove it first, so an interrupted setup reads as missing.
    record.unlink(missing_ok=True)
    env = dict(os.environ, UV_PYTHON_INSTALL_DIR=str(python_home), UV_NO_CONFIG='1', UV_PYTHON_DOWNLOADS='automatic')
    if configuration.is_file():
        home = re.search(r'^home\s*=\s*(.+)$', configuration.read_text(), re.MULTILINE)
        interpreter = Path(home[1].strip()) if home else None
        if venv.is_symlink() or not interpreter or not interpreter.is_relative_to(python_home) or f'python{WHISPERX_PYTHON[:4]}' not in \
                {path.name for path in (venv / 'bin').iterdir()}:
            print(f'Replacing the WhisperX environment at {venv}, which uses another Python.')
            shutil.rmtree(venv)
    if not venv.exists():
        print(f'Installing Python {WHISPERX_PYTHON} for WhisperX (about 20 MB on first run)')
        subprocess.run([uv, 'venv', '--managed-python', '--python', WHISPERX_PYTHON, str(venv)], env=env, check=True)
    print('Installing WhisperX packages (a few hundred MB to download on first run; this can take several minutes)')
    subprocess.run([uv, 'pip', 'sync', '--python', str(venv / 'bin/python'), '--require-hashes', str(WHISPERX_REQUIREMENTS)],
                   env=env, check=True)
    print('Installing WhisperX models (about 830 MB on first run)')
    for directory, (base, files) in WHISPERX_MODEL_FILES.items():
        for name, expected in files.items():
            install_verified(base + name, folder / 'models' / directory / name, expected)
    version = subprocess.run([str(venv / 'bin/python'), '-c', 'from importlib import metadata; print(metadata.version("whisperx"))'],
                             env=env, check=True, capture_output=True, text=True).stdout.strip()
    with NamedTemporaryFile(mode='w', dir=folder, delete=False) as temporary:
        json.dump({'recipe': WHISPERX_RECIPE, 'python': WHISPERX_PYTHON, 'whisperx': version,
                   'requirementsSha256': sha256(WHISPERX_REQUIREMENTS)}, temporary)
    os.replace(temporary.name, record)
    print(f'Installed: WhisperX {version} in {folder}')


def install_ollama_model(folder, model):
    manifest = folder.joinpath('manifests/registry.ollama.ai/library', *model.split(':'))

    def verify():
        data = json.loads(manifest.read_bytes())
        if not data['layers']:
            raise ValueError('Empty Ollama model manifest')
        for layer in [data['config'], *data['layers']]:
            digest = layer['digest']
            if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
                raise ValueError('Invalid Ollama model digest')
            blob = folder / 'blobs' / digest.replace(':', '-')
            if blob.stat().st_size != layer['size'] or sha256(blob) != digest[7:]:
                raise ValueError(f'Ollama model verification failed: {blob}')

    if manifest.exists():
        print(f'Verifying {model}')
        verify()
        print(f'Already installed: {model} in {folder}')
        return
    print(f'Downloading {model} with Ollama')
    with private_ollama(folder) as env:
        subprocess.run(['ollama', 'pull', model], env=env, check=True)
    verify()
    print(f'Installed: {model} in {folder}')


@contextmanager
def private_ollama(folder):
    if not shutil.which('ollama'):
        raise SystemExit('Install the Worker runtime with brew install ollama, then run setup again.')
    folder.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, OLLAMA_MODELS=str(folder.resolve()), OLLAMA_HOST='127.0.0.1:0',
               OLLAMA_NO_CLOUD='1', OLLAMA_NOPRUNE='1')
    # The server owns the model directory. A private port also permits setup
    # while another build or the user's normal Ollama service is running.
    with NamedTemporaryFile() as log:
        server = subprocess.Popen(['ollama', 'serve'], env=env, stdout=subprocess.DEVNULL, stderr=log)
        try:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and server.poll() is None:
                match = re.search(rb'Listening on (127\.0\.0\.1:\d+) \(version ', Path(log.name).read_bytes())
                if match:
                    env['OLLAMA_HOST'] = match[1].decode()
                    yield env
                    return
                time.sleep(0.1)
            raise SystemExit('Could not start the local Ollama resource installer.')
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


# Sound classification was retired in 0.12. A full install removes these known files of the former YAMNet model.
YAMNET_FILES = {
    'saved_model.pb': '672af6e1e34fe15a42d45d70217fd39f97e10aef9b0effbf9b0bf7826fccd462',
    'assets/yamnet_class_map.csv': 'cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2',
    'variables/variables.index': '0bc2ca10e56e8a71b96a2cad26adbbabff927e9344fbd2df8ae7275ddf76ae1e',
    'variables/variables.data-00000-of-00001': 'd6753f22f173b2a8b1ce78918eaae79bf0a41ca61f4cfe9a1b948c97ff094ddc',
}


def install_sony_lut(folder):
    import hashlib
    target = folder / 'sony-s709.cube'
    if target.exists():
        print(f'Already installed: {target}')
    else:
        url = 'https://77snszqv.media.zestyio.com/Slog3-S-Gamut3.Cine_To_s709_V200.zip'
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read(10 * 1024 * 1024 + 1)
        if len(data) > 10 * 1024 * 1024:
            raise ValueError('Sony archive exceeds the expected size.')
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            entry = archive.getinfo('Slog3-S-Gamut3.Cine_To_s709_V200.cube')
            if entry.file_size > 2 * 1024 * 1024:
                raise ValueError('Unexpected Sony table size.')
            table = archive.read(entry)
        if hashlib.sha256(table).hexdigest() != '79f33e0dba22f5e2e9710ef58c6ca3d331304a6dc2b66b5ed5047145acc37a4d':
            raise ValueError('Sony download differs from the expected s709 V200 table.')
        folder.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=folder) as temporary:
            temporary.write(table)
            temporary.flush()
            os.link(temporary.name, target)
        print(f'Installed: {target}')


def ollama_manifest_link(path, ollama):
    # Ollama 0.40 and later keep a second manifest tree whose entries link to
    # manifest blobs in the same store. Only those links are expected.
    blobs = ollama / 'blobs'
    if not path.is_relative_to(ollama / 'manifests-v2') or blobs.is_symlink():
        return False
    target = path.resolve()
    return target.parent == blobs.resolve() and target.is_file()


def prune_worker_models(resources):
    # The WhisperX environment links its interpreter on purpose, so only the retired and Ollama stores are checked.
    for name in ('Whisper', 'Ollama', 'YAMNet'):
        folder = resources / name
        if resources.is_symlink() or folder.is_symlink() or \
                any(path.is_symlink() and not (name == 'Ollama' and ollama_manifest_link(path, folder)) for path in folder.rglob('*')):
            print(f'Skipped model cleanup because {folder} uses linked storage.')
            return
    # WhisperX replaced whisper.cpp in 0.15, so every whisper.cpp model is obsolete.
    whisper = resources / 'Whisper'
    for path in sorted(whisper.glob('ggml-*.bin')):
        if path.is_file():
            path.unlink()
            print(f'Removed obsolete Whisper model: {path}')
    try:
        whisper.rmdir()
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTEMPTY):
            raise

    yamnet = resources / 'YAMNet'
    for version in sorted(yamnet.iterdir()) if yamnet.is_dir() else []:
        if not re.fullmatch(r'[0-9]+', version.name) or not version.is_dir():
            continue
        for name in YAMNET_FILES:
            path = version / name
            if path.is_file():
                path.unlink()
                print(f'Removed obsolete YAMNet file: {path}')
        for directory in [version / 'assets', version / 'variables', version]:
            try:
                directory.rmdir()
            except OSError as error:
                if error.errno not in (errno.ENOENT, errno.ENOTEMPTY):
                    raise
    try:
        yamnet.rmdir()
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTEMPTY):
            raise

    # Only the public library namespace is used by the installer. Let Ollama
    # remove models so it retains blobs still referenced by another tag.
    ollama = resources / 'Ollama'
    required = {model.casefold() for model, folder in worker_models.items() if folder == 'Ollama'}
    stale = []
    for registry in [ollama / 'manifests/registry.ollama.ai/library', ollama / 'manifests-v2/ollama.com/library']:
        for path in sorted(registry.glob('*/*')):
            model = f'{path.parent.name}:{path.name}'
            if path.is_file() and model.casefold() not in required and model not in stale and \
                    re.fullmatch(r'[\w][\w.-]*:[\w][\w.-]*', model):
                stale.append(model)
    if stale:
        with private_ollama(ollama) as env:
            # Ask the private server which entries are models. Stray files in
            # the manifests directory are not cleanup targets.
            api = 'http://' + env['OLLAMA_HOST'] + '/api/'
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with client.open(api + 'tags', timeout=30) as response:
                installed = {entry['name'] for entry in json.load(response)['models']}
            for model in stale:
                if model not in installed:
                    continue
                delete = urllib.request.Request(api + 'delete', method='DELETE', data=json.dumps({'model': model}).encode(),
                                                headers={'Content-Type': 'application/json'})
                with client.open(delete, timeout=60):
                    pass
                print(f'Removed obsolete Ollama model: {model}')


worker_models = {'whisperx': 'WhisperX', 'qwen3:4b-instruct': 'Ollama', 'qwen3-vl:4b-instruct': 'Ollama'}


def setup_worker(resources):
    check_python()
    resources.mkdir(parents=True, exist_ok=True)
    # Serialize full installs targeting this directory, including model cleanup.
    directory = os.open(resources, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        print(f'Setting up Worker resources in {resources}')
        for number, (resource, folder) in enumerate(worker_models.items(), 1):
            print(f'\n[{number}/{len(worker_models) + 1}] {resource}')
            install_resource(resources / folder, resource)
        print(f'\n[{len(worker_models) + 1}/{len(worker_models) + 1}] Removing obsolete models')
        prune_worker_models(resources)
        # Preserve virtual environment paths, including their interpreter symlinks.
        record = NamedTemporaryFile(mode='w', dir=resources, delete=False)
        try:
            with record:
                json.dump({'executable': sys.executable}, record)
            os.replace(record.name, resources / 'worker-python.json')
        finally:
            Path(record.name).unlink(missing_ok=True)
    finally:
        os.close(directory)


def install_resource(folder, resource):
    if resource == 'whisperx':
        install_whisperx(folder)
    elif resource == 'sony-lut':
        install_sony_lut(folder)
    else:
        install_ollama_model(folder, resource)


def main():
    # Show each step as it starts, also when the output goes to a pipe or log.
    sys.stdout.reconfigure(line_buffering=True)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('resource', nargs='?', choices=['worker', *worker_models, 'sony-lut'], default='sony-lut',
                        help='Use worker for the full Worker model set (default: sony-lut).')
    location = parser.add_mutually_exclusive_group()
    location.add_argument('--installed', action='store_true', help='Target the standard installed macOS app.')
    location.add_argument('--destination', type=Path, help='Resources root for worker, or the model/LUT directory for one resource.')
    args = parser.parse_args()
    resources = (Path.home() / 'Library/Application Support/shot-manager/Resources' if args.installed
                 else Path(__file__).resolve().parents[1] / 'resources')
    if args.destination:
        resources = args.destination.expanduser()
    folders = {**worker_models, 'sony-lut': 'LUT' if args.installed else 'luts'}
    if args.resource == 'worker':
        setup_worker(resources)
    else:
        install_resource(resources if args.destination else resources / folders[args.resource], args.resource)


if __name__ == '__main__':
    main()
