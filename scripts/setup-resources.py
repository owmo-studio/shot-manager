"""Install optional camera and Worker resources for Shot Manager."""
import argparse
import hashlib
import io
import json
import re
import time
import os
import shutil
import subprocess
from pathlib import Path
from tempfile import NamedTemporaryFile
import urllib.request
import zipfile

def install_small_en(folder):
    name = 'ggml-small.en.bin'
    expected = 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d'

    def verified(path):
        digest = hashlib.sha256()
        with path.open('rb') as source:
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        return digest.hexdigest() == expected

    target = folder / name
    if target.exists() or target.is_symlink():
        if target.is_file() and verified(target):
            print(f'Already installed: {target}')
            return
        raise SystemExit(f'Unexpected file at {target}. Move it aside before installing the model.')

    folder.mkdir(parents=True, exist_ok=True)
    previous = Path.home() / 'Library/Application Support/Shot Manager/Whisper' / name
    with NamedTemporaryFile(dir=folder) as temporary:
        if previous.is_file() and verified(previous):
            print('Reusing the verified model from the earlier worker setup.')
            with previous.open('rb') as source:
                shutil.copyfileobj(source, temporary)
            temporary.flush()
        else:
            subprocess.run(['curl', '--fail', '--location', '--retry', '2', '--output', temporary.name,
                            f'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/{name}'], check=True)
        if not verified(Path(temporary.name)):
            raise SystemExit('Model checksum verification failed.')
        try:
            os.link(temporary.name, target)
        except FileExistsError:
            if not target.is_file() or not verified(target):
                raise SystemExit(f'Another file appeared at {target} during setup.')
    print(f'Installed: {target}')


def install_ollama_model(folder):
    model = 'qwen3:4b-instruct'
    manifest = folder / 'manifests/registry.ollama.ai/library/qwen3/4b-instruct'

    def verify():
        data = json.loads(manifest.read_bytes())
        if not data['layers']:
            raise ValueError('Empty Ollama model manifest')
        for layer in [data['config'], *data['layers']]:
            digest = layer['digest']
            if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
                raise ValueError('Invalid Ollama model digest')
            blob = folder / 'blobs' / digest.replace(':', '-')
            checksum = hashlib.sha256()
            with blob.open('rb') as source:
                for chunk in iter(lambda: source.read(1024 * 1024), b''):
                    checksum.update(chunk)
            if blob.stat().st_size != layer['size'] or checksum.hexdigest() != digest[7:]:
                raise ValueError(f'Ollama model verification failed: {blob}')

    if manifest.exists():
        verify()
        print(f'Already installed: {model} in {folder}')
        return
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
                    subprocess.run(['ollama', 'pull', model], env=env, check=True)
                    verify()
                    print(f'Installed: {model} in {folder}')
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


def install_sony_lut(folder):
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


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('resource', nargs='?', choices=['sony-lut', 'small.en', 'qwen3:4b-instruct'], default='sony-lut')
location = parser.add_mutually_exclusive_group()
location.add_argument('--installed', action='store_true', help='Target the standard installed macOS app.')
location.add_argument('--destination', type=Path, help='Install directly in this directory.')
args = parser.parse_args()
if args.destination:
    folder = args.destination.expanduser()
elif args.installed:
    resources = Path.home() / 'Library/Application Support/shot-manager/Resources'
    folder = resources / {'small.en': 'Whisper', 'sony-lut': 'LUT', 'qwen3:4b-instruct': 'Ollama'}[args.resource]
else:
    resources = Path(__file__).resolve().parents[1] / 'resources'
    folder = resources / {'small.en': 'Whisper', 'sony-lut': 'luts', 'qwen3:4b-instruct': 'Ollama'}[args.resource]

if args.resource == 'small.en':
    install_small_en(folder)
elif args.resource == 'qwen3:4b-instruct':
    install_ollama_model(folder)
else:
    install_sony_lut(folder)
