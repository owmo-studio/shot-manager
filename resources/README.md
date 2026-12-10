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

Development resources live in the checkout’s `resources/` folder. The standard installed app uses `~/Library/Application Support/shot-manager/Resources/`. For a custom profile, pass `worker --destination "/path/to/Resources"`. To install just one model, substitute its target from the table for `worker`. For an individual target, `--destination` points directly to its resource directory, such as `Resources/Whisper` or `Resources/Ollama`.

| Model target | Location under Resources | Purpose |
| --- | --- | --- |
| `small.en` | `Whisper/ggml-small.en.bin` | Timed English dialogue |
| `yamnet` | `YAMNet/1/` | TensorFlow SavedModel with its weights and sound class map |
| `qwen3:4b-instruct` | `Ollama/` | Text analysis and tag suggestions |
| `qwen3-vl:4b-instruct` | `Ollama/` | Sampled frame descriptions |

The script verifies the Whisper checkpoint, the pinned YAMNet v1 archive and its extracted files, and the blobs for each Ollama manifest. It uses a private loopback Ollama server to pull missing Ollama models. [Worker dependencies](../README.md#requirements)

After the full `worker` install verifies every required model, it removes obsolete `ggml-*.bin` Whisper checkpoints, model files in older or unused numbered YAMNet versions, and superseded Ollama library tags in Shot Manager’s model store. Ollama retains weights shared with current models. Setup prints what it removes. Optional LUTs and the personal Ollama store are outside the cleanup scope. Single-resource installs skip cleanup.

Google publishes YAMNet under Apache 2.0. Its class names come from Google’s AudioSet ontology, available under CC BY-SA 4.0. [YAMNet model](https://www.kaggle.com/models/google/yamnet) · [AudioSet attribution and license](https://research.google.com/audioset/download.html)

For viewing LUTs, use a 3D `.cube` table with a 0–1 input range and up to 65 points per axis. Restart Shot Manager after installing the file. Development builds also look in the active profile’s installed `Resources/LUT/` folder if the checkout has no usable LUT for that profile.
