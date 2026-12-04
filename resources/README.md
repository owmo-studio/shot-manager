# Application resources

Every build includes the app icon. Camera LUTs are optional and sourced separately under their vendors’ licenses.

| Capture profile | Required filename | Source |
| --- | --- | --- |
| Sony S-Log3 / S-Gamut3.Cine | `sony-s709.cube` | [Sony Cine s709 V200](https://sony-cinematography.com/resources/luts/) |
| Apple Log / BT.2020 (original Apple Log) | `apple-log-rec709.cube` | [Apple Developer Downloads](https://developer.apple.com/download/all/?q=Apple%20Log) |

Run the setup script from the repository root. Use the row for the app you launch.

| Resource | Development (`npm run dev`) | Installed app (Applications) |
| --- | --- | --- |
| English model for transcription | `python3 scripts/setup-resources.py small.en` | `python3 scripts/setup-resources.py small.en --installed` |
| Qwen model for transcript analysis | `python3 scripts/setup-resources.py qwen3:4b-instruct` | `python3 scripts/setup-resources.py qwen3:4b-instruct --installed` |
| Optional Sony LUT | `python3 scripts/setup-resources.py sony-lut` | `python3 scripts/setup-resources.py sony-lut --installed` |
| Optional Apple LUT | Copy `apple-log-rec709.cube` into `resources/luts/` | Choose **Advanced → Open Resources Folder** and copy `apple-log-rec709.cube` into `LUT/` |

Development resources live in the checkout’s `resources/` folder. The standard installed app uses `~/Library/Application Support/shot-manager/Resources/`. Both read the model from `Whisper/ggml-small.en.bin` within their respective folders. The setup script verifies the 466 MiB model download and reuses an existing verified file. For a custom app profile, use `--destination` with the path to its `Resources/Whisper` directory. [Worker prerequisites](../README.md#requirements) · [Model download](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-small.en.bin)

For transcript analysis, install the runtime with `brew install ollama`. The setup script pulls the model into `Ollama/` under the build’s Resources folder and verifies its blobs. For custom profiles, pass `--destination` with the profile’s `Resources/Ollama` path. Both setup and the Worker start their own loopback Ollama server using that store.

For viewing LUTs, use a 3D `.cube` table with a 0–1 input range and up to 65 points per axis. Reselect the shot after installing the file.
