# Shot Manager

Shot Manager is a macOS app for organizing footage in a local or NAS Library and exporting selected shots for editing.

`This project is developed using OpenAI Codex; use it at your own risk!`

## Requirements

- To run Shot Manager: macOS, FFmpeg, and FFprobe. Proxy encoding requires the `prores_ks` encoder and the scale filter’s `reset_sar` option.
- To develop or package the app: Node.js 22.12 or later with npm.

Install the media tools on each Mac with Homebrew:

```sh
brew install ffmpeg
```

On each Mac that will transcribe footage, install the Homebrew CLI. The Apple silicon formula v1.9.6 passed the [issue #3 timing checks](https://github.com/owmo-studio/shot-manager/issues/3#issuecomment-7293820918).

```sh
brew install whisper.cpp
```

On each Mac that will generate contextual tags, install Ollama with Homebrew:

```sh
brew install ollama
```

Both builds use the same Homebrew tools on a Mac. Each build reads its own resource folder. If you use both builds, follow both sets of resource instructions below. The setup commands use Python 3 and run from the repository root (the folder containing `scripts/`). [Development](#development) · [Installed app](#install)

## Development

After cloning the repository, run `npm ci` from its root. Install the Homebrew tools listed under [Requirements](#requirements).

**For transcription**, install the English model into `resources/Whisper/ggml-small.en.bin` in the checkout:

```sh
python3 scripts/setup-resources.py small.en
```

**For transcript analysis**, install the local tagging model:

```sh
python3 scripts/setup-resources.py qwen3:4b-instruct
```

**For optional camera previews**, install the Sony LUT into `resources/luts/`:

```sh
python3 scripts/setup-resources.py sony-lut
```

For Apple Log previews, place the Apple LUT in `resources/luts/` as `apple-log-rec709.cube`. [LUT downloads](resources/README.md)

Launch the app with `npm run dev`. Enable Worker Mode to transcribe. If it was already on when you installed the model, turn it off and back on.

## Package

`npm run package`

## Install

Open the DMG and drag Shot Manager into Applications. Install the Homebrew tools listed under [Requirements](#requirements). To run the resource setup commands, open Terminal at the root of a [Shot Manager source checkout](https://github.com/owmo-studio/shot-manager). The `--installed` flag targets the standard app’s `~/Library/Application Support/shot-manager/Resources/` folder.

**For transcription**, install the English model into `Whisper/ggml-small.en.bin` in that folder:

```sh
python3 scripts/setup-resources.py small.en --installed
```

**For transcript analysis**, install the tagging model in the active Resources folder:

```sh
python3 scripts/setup-resources.py qwen3:4b-instruct --installed
```

**For optional camera previews**, install the Sony LUT into `LUT/`:

```sh
python3 scripts/setup-resources.py sony-lut --installed
```

For Apple Log previews, choose **Advanced → Open Resources Folder** in Shot Manager and place the Apple LUT in `LUT/` as `apple-log-rec709.cube`. [LUT downloads](resources/README.md)

Launch Shot Manager from Applications and enable Worker Mode to transcribe. If it was already on when you installed the model, turn it off and back on.

## Usage

### Import & Commit media

1. In **Configuration**, choose a Library folder on a local drive or mounted NAS and click **Save**.
2. In **Import**, drop video files or folders and add any metadata you want. Shot Manager inspects the originals and prepares thumbnails.
3. Select shots and click **Commit**. With no selection, Commit reviews all eligible shots in the current view. Eject a shot to remove it from Import.

Commit copies the full-resolution video as-is and leaves the original in place. Each shot gets a sampled SHA-256 fingerprint (`<id>`) that identifies its files in the Library folder.

```text
<id>.source.<ext>     Original video in its recorded format
<id>.proxy.mov        Worker-generated ProRes 422 Proxy, up to 1280 pixels on the long edge
<id>.transcript.json  Completed transcription or no-transcript result
<id>.thumb.jpg        Selected thumbnail
<id>.metadata.json    Original filename, technical details, and your shot attributes
```

Shot Manager writes the JSON after the source and thumbnail transfers succeed. After the receipt is saved, the shot leaves Import and appears in Library. You can then eject the source, even with every worker offline.

### Menu bar

Close the main window or press **Command–Q** to hide it. Processing, Commits, and Exports continue in the background. Use the Shot Manager menu bar icon to show or hide the window. To quit, choose **Exit** from the icon or **Quit Shot Manager** from the application menu. Enable **Start with main window hidden** in Configuration to open directly in the menu bar on future launches.

### Worker Mode

Enable **Worker Mode** using the switch beside Processing on each Mac you want to process Library footage. Leave Shot Manager running on the worker with the same Library selected. Each instance checks the Library every ten seconds. A worker picks up missing proxies and transcripts independently, including footage committed while it was offline. A shared claim expires after 90 seconds without renewal, allowing another worker to take over.

Turn Worker Mode off to stop this Mac’s current job and release its claim. Remote progress has a striped fill. Open **Session diagnostics** beside the application status to inspect, copy, or clear errors from this launch. When Worker Mode starts, the Processing Queue lists missing FFmpeg, FFprobe, or Whisper requirements, and Session diagnostics includes their install commands.

The filmstrip shows proxy status and the caption box shows transcript status. A white slashed caption box means the shot has a completed no-transcript result, including when Whisper returned only `[BLANK_AUDIO]`. The readiness indicator is an empty ring while queued, solid yellow during processing, blue when ready, and green during an active Export. For any completed no-transcript result, Export skips the SRT and preserves any subtitle already in the destination. A red Library card marks a shot with a media readiness error. The bottom-left status counts affected shots across the Library, including shots hidden by filters. Hover over the red exclamation for the error and refresh the Library after correcting the problem. You can edit metadata during processing.

Transcription uses the first audio stream from the Library original. For both constant- and variable-frame-rate footage, the Worker pads or trims audio to the playable picture. On variable-frame-rate footage, subtitles start from media zero when the original has no timecode. A nonzero start uses the counting rate from the original’s timecode track. If the source timecode cannot be resolved, the Worker records a no-transcript result and the media can still export. To retry clips rejected for variable frame rate by an earlier build, enable Worker Mode and refresh the Library.

### Transcript Analysis

When Worker Mode starts, **Session diagnostics** lists any missing Ollama executable or tagging model on that Mac and how to install it. A Worker can still generate proxies and transcribe footage while tagging is pending.

A tagging Worker checks new and existing Library transcripts. It sends one shot’s dialogue to a local Ollama process and asks for up to eight contextual entries. The Worker splits compound entries into individual tags and commits new tags to the shot. Edit these tags like any other. Library text search matches singular and plural terms such as `tool` and `tools`.

The **Insights** indicator at the top right of a Library thumbnail shows a spinner during analysis and a white four-point star when analysis finds tags. Queued shots, shots without speech, and analyses that find zero tags have no icon. Earlier Workers recorded only that analysis finished, so their results stay blank until a future analysis confirms insights. Click a red **!** on the thumbnail to retry a failure. During analysis, a white bar moves along the thumbnail and the local Worker’s Processing Queue bar animates. Export can start as soon as the media is ready.

Reprocessing a transcript makes its replacement eligible for tagging again. Existing tags stay on the shot. A Worker can add a previously removed tag if the new analysis returns it.

### Reprocess Library shots

Select shots in **Library**, then choose **Advanced → Reprocess Shots**. **Proxies** and **Transcripts** are both checked by default. To redo only transcription, uncheck **Proxies**. This keeps existing proxies and clears the selected shots’ transcript records, including “no transcript” results. Review the filenames, use **×** to exclude a shot or **−** to include it again, and confirm with **Reprocess Shots**. You can confirm with Workers offline. The next available Worker rebuilds missing results from the Library originals, and Export waits for both.

### Camera recognition

Shot Manager reads device information embedded in each original. Import scans MP4, MOV, MXF, M4V, MTS, M2TS, AVI, MKV, and WebM files.

- Sony FX30
- Sony ZV-E10 II
- Apple iPhone

Optional Sony S-Log3 and Apple Log viewing LUTs apply to previews and thumbnails. After installing a LUT, reselect the shot to use it. [Supported LUTs and required filenames](resources/README.md)

### Export

Select Library shots and click **Export** beside **Commit** to choose a destination. A yellow review row means the shot is waiting for its proxy or transcript result. Ready shots export first. Speech produces a source-aligned subtitle file in `Transcripts/<fingerprint>.srt`. In Resolve, select the original Media Pool clip and choose **AI Tools → Audio Transcription → Import from Subtitles** to attach it. When each export starts it uses the latest committed Library metadata. Sources use the full shot fingerprint and their source extension, and matching proxies use `Proxy/<fingerprint>.mov`. For DaVinci Resolve, `_metadata.csv` matches shots by the exported source filename and includes a readable Clip Name based on the original camera filename. Re-exporting into a folder with files under the previous naming scheme keeps those files and their CSV rows.

When importing `_metadata.csv` into Resolve, keep filename and clip start/end timecode matching enabled for rows with **Start TC** and **End TC**. Export reads the original media, including shots already in the Library. If a row has blank timing fields or you have overridden its timecode in Resolve, use filename matching alone.

Use the first merge option to import populated cells and preserve existing values for blank cells. Choose the second option when blank cells should clear those fields in Resolve.
