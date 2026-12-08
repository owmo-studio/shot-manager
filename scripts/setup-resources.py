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
import tarfile
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
import urllib.request
import zipfile

def sha256(path):
    import hashlib
    digest = hashlib.sha256()
    with path.open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


WHISPER_FILENAME = 'ggml-small.en.bin'
YAMNET_VERSION = '1'


def install_small_en(folder):
    name = WHISPER_FILENAME
    expected = 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d'

    target = folder / name
    if target.exists() or target.is_symlink():
        if target.is_file() and sha256(target) == expected:
            print(f'Already installed: {target}')
            return
        raise SystemExit(f'Unexpected file at {target}. Move it aside before installing the model.')

    folder.mkdir(parents=True, exist_ok=True)
    previous = Path.home() / 'Library/Application Support/Shot Manager/Whisper' / name
    with NamedTemporaryFile(dir=folder) as temporary:
        if previous.is_file() and sha256(previous) == expected:
            print('Reusing the verified model from the earlier worker setup.')
            with previous.open('rb') as source:
                shutil.copyfileobj(source, temporary)
            temporary.flush()
        else:
            subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--output', temporary.name,
                            f'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{name}'], check=True)
        if sha256(Path(temporary.name)) != expected:
            raise SystemExit('Model checksum verification failed.')
        try:
            os.link(temporary.name, target)
        except FileExistsError:
            if not target.is_file() or sha256(target) != expected:
                raise SystemExit(f'Another file appeared at {target} during setup.')
    print(f'Installed: {target}')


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
        verify()
        print(f'Already installed: {model} in {folder}')
        return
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


YAMNET_FILES = {
    'saved_model.pb': '672af6e1e34fe15a42d45d70217fd39f97e10aef9b0effbf9b0bf7826fccd462',
    'assets/yamnet_class_map.csv': 'cdf24d193e196d9e95912a2667051ae203e92a2ba09449218ccb40ef787c6df2',
    'variables/variables.index': '0bc2ca10e56e8a71b96a2cad26adbbabff927e9344fbd2df8ae7275ddf76ae1e',
    'variables/variables.data-00000-of-00001': 'd6753f22f173b2a8b1ce78918eaae79bf0a41ca61f4cfe9a1b948c97ff094ddc',
}


def install_yamnet(folder):
    target = folder / YAMNET_VERSION
    files = YAMNET_FILES

    def verify(directory):
        for name, digest in files.items():
            path = directory / name
            if not path.is_file() or sha256(path) != digest:
                raise SystemExit(f'Missing or unexpected YAMNet file: {path}')

    if target.exists() or target.is_symlink():
        verify(target)
        print(f'Already installed: {target}')
        return

    folder.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=folder) as tmp:
        archive = Path(tmp) / 'download.tar.gz'
        subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--output', str(archive),
                        f'https://tfhub.dev/google/yamnet/{YAMNET_VERSION}?tf-hub-format=compressed'], check=True)
        if sha256(archive) != 'b80da2a1a56926fb0767205051a200dd7b3beaf3ea1ea126c42a53943996e5e0':
            raise SystemExit('YAMNet archive checksum verification failed.')
        staged = Path(tmp) / 'model'
        with tarfile.open(archive, 'r:gz') as model:
            for name in files:
                entry = model.getmember(name)
                if not entry.isfile():
                    raise SystemExit(f'Unexpected YAMNet archive entry: {name}')
                path = staged / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with model.extractfile(entry) as source, path.open('xb') as output:
                    shutil.copyfileobj(source, output)
        verify(staged)
        try:
            staged.rename(target)
        except OSError:
            if not target.is_dir():
                raise
            verify(target)
    print(f'Installed: {target}')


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


def prune_worker_models(resources):
    for name in set(worker_models.values()):
        folder = resources / name
        if resources.is_symlink() or folder.is_symlink() or any(path.is_symlink() for path in folder.rglob('*')):
            print(f'Skipped model cleanup because {folder} uses linked storage.')
            return
    whisper = resources / 'Whisper'
    for path in sorted(whisper.glob('ggml-*.bin')):
        if path.name.casefold() != WHISPER_FILENAME.casefold() and path.is_file():
            path.unlink()
            print(f'Removed obsolete Whisper model: {path}')

    for version in sorted((resources / 'YAMNet').iterdir()):
        if version.name == YAMNET_VERSION or not re.fullmatch(r'[0-9]+', version.name) or not version.is_dir():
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

    # Only the public library namespace is used by the installer. Let Ollama
    # remove models so it retains blobs still referenced by another tag.
    ollama = resources / 'Ollama'
    registry = ollama / 'manifests/registry.ollama.ai/library'
    required = {model.casefold() for model, folder in worker_models.items() if folder == 'Ollama'}
    stale = []
    for path in sorted(registry.glob('*/*')):
        model = f'{path.parent.name}:{path.name}'
        if path.is_file() and model.casefold() not in required and re.fullmatch(r'[\w][\w.-]*:[\w][\w.-]*', model):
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


worker_models = {'small.en': 'Whisper', 'yamnet': 'YAMNet', 'qwen3:4b-instruct': 'Ollama', 'qwen3-vl:4b-instruct': 'Ollama'}


def setup_worker(resources):
    check_python()
    resources.mkdir(parents=True, exist_ok=True)
    # Serialize full installs targeting this directory, including model cleanup.
    directory = os.open(resources, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(directory, fcntl.LOCK_EX)
        for resource, folder in worker_models.items():
            install_resource(resources / folder, resource)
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
    if resource == 'small.en':
        install_small_en(folder)
    elif resource == 'yamnet':
        install_yamnet(folder)
    elif resource == 'sony-lut':
        install_sony_lut(folder)
    else:
        install_ollama_model(folder, resource)


def main():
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
