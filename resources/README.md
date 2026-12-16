# Application resources

Every build includes the app icon. Camera LUTs are optional and sourced separately under their vendors’ licenses.

| Capture profile | Required filename | Source |
| --- | --- | --- |
| Sony S-Log3 / S-Gamut3.Cine | `sony-s709.cube` | [Sony Cine s709 V200](https://sony-cinematography.com/resources/luts/) |
| Apple Log / BT.2020 (original Apple Log) | `apple-log-rec709.cube` | [Apple Developer Downloads](https://developer.apple.com/download/all/?q=Apple%20Log) |

For development, run setup from the repository root. For an installed app, run its bundled script from any Terminal directory.

| Resource | Development (`npm run dev`) | Installed app (Applications) |
| --- | --- | --- |
| Full Worker model set | `python3 scripts/setup-resources.py worker` | `python3 "/Applications/Shot Manager.app/Contents/Resources/setup-resources.py" worker --installed` |
| Optional Sony LUT | `python3 scripts/setup-resources.py sony-lut` | `python3 "/Applications/Shot Manager.app/Contents/Resources/setup-resources.py" sony-lut --installed` |
| Optional Apple LUT | Copy `apple-log-rec709.cube` into `resources/luts/` | Choose **Advanced → Open Resources Folder** and copy `apple-log-rec709.cube` into `LUT/` |

Development resources live in the checkout’s `resources/` folder. The standard installed app uses `~/Library/Application Support/shot-manager/Resources/`. For a custom profile, pass `worker --destination "/path/to/Resources"`. To install just one model, substitute its target from the table for `worker`. For an individual target, `--destination` points directly to its resource directory, such as `Resources/WhisperX` or `Resources/Ollama`.

| Model target | Location under Resources | Purpose |
| --- | --- | --- |
| `whisperx` | `WhisperX/` | English dialogue with word start and end times: a pinned Python 3.12 environment (`python/`, `venv/`), faster-whisper small.en and the wav2vec2 alignment model (`models/`). Requires `uv` |
| `qwen3:4b-instruct` | `Ollama/` | Text analysis and tag suggestions |
| `qwen3-vl:4b-instruct` | `Ollama/` | Sampled frame descriptions |

The script installs WhisperX from the hash-pinned `scripts/whisperx-requirements.txt`, verifies the WhisperX model files, and verifies the blobs for each Ollama manifest. Deleting `WhisperX/` removes WhisperX completely. It uses a private loopback Ollama server to pull missing Ollama models. [Worker dependencies](../README.md#requirements)

After the full `worker` install verifies every required model, it removes the obsolete `ggml-*.bin` whisper.cpp checkpoints that transcribed dialogue before 0.15, the known model files of the retired YAMNet sound classifier, and superseded Ollama library tags in Shot Manager’s model store. Ollama retains weights shared with current models. Setup prints what it removes. Optional LUTs and the personal Ollama store are outside the cleanup scope. Single-resource installs skip cleanup.

For viewing LUTs, use a 3D `.cube` table with a 0–1 input range and up to 65 points per axis. Restart Shot Manager after installing the file. Development builds also look in the active profile’s installed `Resources/LUT/` folder if the checkout has no usable LUT for that profile.
