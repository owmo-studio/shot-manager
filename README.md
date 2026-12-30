# Shot Manager

Shot Manager is a macOS app for organizing footage in a local or NAS Library and exporting selected shots for editing.

`This project is developed using OpenAI Codex; use it at your own risk!`

## Requirements

- Shot Manager runs on macOS. Media inspection uses FFprobe; thumbnail generation and optional proxy playback use FFmpeg. Worker proxy encoding requires the `prores_ks` encoder and the scale filter’s `reset_sar` option.
- To develop or package the app: Node.js 22.12 or later with npm.

For a Worker, install the command-line dependencies in one Homebrew command. Worker setup runs with the Python 3.9+ selected by your Terminal, including pyenv and virtual environments. It then uses uv to give WhisperX its own pinned Python 3.12 and packages inside the Resources folder, so transcription never depends on the Mac's Python.

```sh
brew install ffmpeg uv ollama
```

The Worker model setup below provisions WhisperX for dialogue (about 1.8 GB with its models) and Ollama models for text and video frames.

Homebrew tools are shared by both builds. Use the model setup command for the build you run. [Development](#development) · [Installed app](#install)

## Development

After cloning the repository, run `npm ci` from its root. Install the Homebrew tools listed under [Requirements](#requirements).

Install all Worker models into the checkout’s `resources/` directory with one command.

```sh
python3 scripts/setup-resources.py worker
```

**For optional camera previews**, install the Sony LUT into `resources/luts/`:

```sh
python3 scripts/setup-resources.py sony-lut
```

For Apple Log previews, place the Apple LUT in `resources/luts/` as `apple-log-rec709.cube`. [LUT downloads](resources/README.md)

Launch the app with `npm run dev`. Enable Worker Mode to process shots. If it was already on when you installed the model, turn it off and back on.

## Package

`npm run package`

## Install

Open the DMG and drag Shot Manager into Applications. Install the Homebrew tools listed under [Requirements](#requirements). Open Terminal and run the setup script included in the app. If the app or profile is in a custom location, the Worker setup warning gives the command for that location. The `--installed` flag targets the standard app’s `~/Library/Application Support/shot-manager/Resources/` folder.

Install all Worker models into the installed app’s Resources folder with one command.

```sh
python3 "/Applications/Shot Manager.app/Contents/Resources/setup-resources.py" worker --installed
```

Worker setup checks SHA-256 and ctypes and saves the interpreter path in the local Resources folder. Worker Mode checks that interpreter when enabled. If you move or replace it, rerun setup with your preferred python3. The script verifies existing models and downloads missing ones. After an interrupted download, rerun the same command. [Resource locations and individual model setup](resources/README.md)

**For optional camera previews**, install the Sony LUT into `LUT/`:

```sh
python3 "/Applications/Shot Manager.app/Contents/Resources/setup-resources.py" sony-lut --installed
```

For Apple Log previews, choose **Advanced → Open Resources Folder** in Shot Manager and place the Apple LUT in `LUT/` as `apple-log-rec709.cube`. [LUT downloads](resources/README.md)

Launch Shot Manager from Applications and enable Worker Mode to process shots. If it was already on when you installed the model, turn it off and back on.

## Usage

### Import & Commit media

1. In **Configuration**, choose a Library folder on a local drive or mounted NAS and click **Save**.
2. In **Import**, drop video or audio files or folders and add any metadata you want. Shot Manager inspects the originals and prepares thumbnails.
3. Select shots and click **Commit**. With no selection, Commit reviews all eligible shots in the current view. A shot that can’t be read is listed in red as **Skip** and stays in Import with an error, while the others are committed. **Session diagnostics** has the reason. Eject a shot to remove it from Import.

Commit copies the full-resolution video as-is and leaves the original in place. After each copy, Shot Manager reads both files back and compares their size and 64 samples spread from the first byte to the last (files up to 16 MB are compared whole). On a network Library the samples are read from the server, not from this Mac’s memory. A copy that doesn’t match is not committed: the card shows an error, and committing again replaces the copy. The check catches missing, blank or cut-off stretches, but not a small change between samples. Each shot gets a sampled SHA-256 fingerprint (`<id>`) that identifies its files in the Library folder.

```text
<id>.source.<ext>     Original video in its recorded format
<id>.proxy.mov        Worker-generated ProRes 422 Proxy, up to 1280 pixels on the long edge
<id>.transcript.json  Completed transcription or no-transcript result
<id>.thumb.jpg        Selected thumbnail
<id>.metadata.json    Original filename, technical details, and your shot attributes
<id>.embedded.json    Original Import inspector sections (camera XML, container and stream details)
```

Shot Manager writes the JSON after the source and thumbnail transfers succeed. After the receipt is saved, the shot leaves Import and appears in Library. You can then eject the source, even with every worker offline.

**Embedded** shows the same snapshot in Import and Library. Viewing a committed shot reads the snapshot, not the video. The separate **Record** contains Shot Manager’s editable attributes and ingestion information.

For a Library created before snapshots were saved, run the one-time backfill from this checkout after `npm run build`. Without `--apply` it inventories JSON records only:

```sh
node out/main/backfill-embedded.cjs "/absolute/path/to/library"
node out/main/backfill-embedded.cjs --apply "/absolute/path/to/library"
```

The second command inspects only originals missing a snapshot. Existing snapshots are not replaced. It does not rebuild proxies or Insights, modify shot attributes, or queue work. For older shots, FFprobe’s filename reflects the stored Library original rather than the original import path.

### Menu bar

Close the main window or press **Command–Q** to hide it. The app also leaves the Dock until you show the window again. Processing, Commits, and Exports continue in the background. Use the Shot Manager menu bar icon to show or hide the window. To quit, choose **Exit** from the icon or **Quit Shot Manager** from the application menu. Check **Hide on Launch** in the icon's menu to open directly in the menu bar on future launches. If macOS ends the process that draws the window, Shot Manager restores the window by itself, and **Session diagnostics** has the reason.

### Worker Mode

Enable **Worker Mode** beside Processing on each Mac that should pick up Library jobs. A Worker runs one eligible job at a time, in queue order. The Processing count includes queued and running Proxy and Analysis jobs across the Library, even when this Mac is offline as a Worker. The switch turns on while Shot Manager checks all required tools and models. Jobs start after the check passes. If anything is missing, the switch turns off and a warning shows two commands you can copy into Terminal. Diagnostics lists the missing items. After installing the missing items, turn Worker Mode on again.

### Shot Analysis and Media Readiness

Commit queues the proxy. Once it is published, one Worker claims the shot for Analysis. The filmstrip on the thumbnail shows Proxy status. The star shows Analysis waiting, running, or complete. If Proxy or Insights fails, its icon returns to not ready. Select the affected shots and click **Retry failed processing** in the inspector to requeue just their failed work, or use **Refresh Library** or **Refresh Processing** to retry failed shots across the Library. Worker Mode can stay off on the Mac requesting the retry. Diagnostics contains the error details. Closing the main window leaves the Worker running. Turning Worker Mode off releases the claim. If a Worker disappears, another can take over after the 90-second lease expires.

The shot inspector keeps these optional fields: Brand, Series, Production, Sequence, Shot, Take, Camera, Key audio, Rank, Role, Scene, Notes, and Tags. The Key audio drop-down beside Camera marks a clip's audio as Dialogue or Music for its take in the agent digest; any number of clips in a take can be key audio. Thumbnails show Sequence at top left, Shot and Take together at bottom left, and Camera at bottom right, hiding empty values. Sequence groups related footage; Shot identifies an intended shot within the project/sequence; Take is a positive integer. Camera is an editorial role (A, B, C, S for screen or game capture, or W for separately recorded audio) and Rank applies only to the selected clip. Notes are editor direction: they export but do not match shot search. The export digest carries every field under each clip’s `attributes`, with `keyAudio` as `dialogue`, `music` or null. The Resolve CSV has a column with the same name for each field.

The Take label turns red when a Take looks wrong: another clip of the same Shot and Take has the same Camera, a take number is skipped, or the clip has no Take while others of its Shot do. **Session diagnostics** says why. Clips with no Camera are compared by recognized device, and separately recorded audio can repeat in a take. The warning is only advice: nothing is changed for you, and Commit and Export are not affected.

Role says how a clip is meant to be used in the edit. It is set by hand, shows as a letter on each card, and exports to the digest and the Resolve CSV:

| Role | Digest value | Meaning |
| --- | --- | --- |
| A — Narrative | `a-roll` | The primary footage carrying the core story, dialogue, or main subject action. |
| B — Illustrative | `b-roll` | Supplemental shots that directly show or demonstrate what is being discussed in the main narrative. |
| C — Cutaway | `cutaway` | Tangential shots outside the immediate action that build the broader world, add texture, or pace the edit. |
| E — Establishing | `establishing` | Wide shots that orient the viewer to the overall location, environment, or time of a scene. |
| T — Transition | `transition` | Intentional movement or match-cut shots filmed specifically to bridge two separate moments or scenes. |

The digest's `roleLegend` carries these definitions, and `conventions.roles` tells the editing agent how to use each role. The definitions live in `roleLabels` in `shared/organization.ts`.

When moving from RC24, quit Shot Manager on all Macs first. Run the offline `scripts/migrate-shot-metadata.py` once with `--library /path/to/library` and once per existing Mac with `--profile "$HOME/Library/Application Support/shot-manager/Shot Manager Cache"`. The default is a dry run; add `--apply --backup-parent /path/to/scratch` to back up the original JSON and publish the reviewed changes. The packaged app includes the same script in Contents/Resources. Group becomes Shot verbatim, Sequence and Take are initially blank, and no media or Analysis outputs need rebuilding. Existing export folders are not migrated.

Analysis uses the proxy. It checks what every audio track holds, extracts the ones with speech at their existing rate, and checks the picture every half second. The Worker compares small previews in memory and picks the middle frame of each visually similar run. It saves at most one local JPEG per second of footage for Ollama, preferring the longer run when two land in the same second. There is no special opening or closing sample. The track check labels each channel as speech, a copy of another track, another sound, or silent. The usual safety track is a copy, so it is not transcribed again. Each other voice on a track of its own adds about one more transcription. Track 1 is the main transcript, used for subtitles and tags, unless only another track has speech. Clips analysed before 0.23 had only track 1 checked; rebuild their Analysis to check the rest. WhisperX transcribes the dialogue with Whisper small.en and force-aligns each word's start and end to the audio. Ollama describes individual frames. The local text model nominates search terms separately from dialogue and visual observations. It then scores each term against the cited evidence on a common scale. Up to ten entries scoring 4 or 5 are selected across both sources. Selection happens before compound entries are split into searchable words and merged into the shot’s tags. Filler words such as "and", "in" or "the" are left out when an entry is split. Library search uses those tags. The Insights JSON retains the timed evidence, including observations that yielded no tag. Audio, images and intermediate recognizer files are temporary on the Worker.

Media Readiness requires both the proxy and completed Analysis. No audio, no dialogue, or completion with warnings can all be ready. A failed stage holds that shot’s Export. Retry reuses valid stage results. Other ready shots can export while it waits.

In each exported Insights file, `dialogue.result.cues` contains verbatim speech and `visual.result.frames` contains descriptions at the exact representative frame times (`timeMs`). With adaptive sampling, each `sampleSpanMs` pair gives the first and last similar sampled frame timestamps, inclusive; this is not an action duration or a suggested cut. All times are integer milliseconds from the first playable picture. Each item in `synthesis.result.findings` names its evidence source and the zero-based index into the corresponding array. For grouped dialogue, an optional inclusive `endIndex` identifies the last cue. In new analyses, `synthesis.result.tagJudge.candidates` records each nominated entry, its common score (0 for insufficient support, 1–5 for search usefulness), and its indexes into `findings`. `selectedEntries` in the same object lists the chosen entries before splitting. Shots analysed before 0.12 also have `sounds.result.windows` with scored sound-classifier labels, which their findings may cite. New analyses run no sound classifier and have no `sounds` stage. The SRT separately uses the source timecode for Resolve.

New frame observations also carry a `shotType` from the same vision request: one of `talking`, `action`, `person`, `overhead`, `pov`, `detail`, `screen` or `unusable`, judged from the picture alone. These are editing hints, not tag evidence or motion analysis. Shots analysed by 0.13.0 or earlier have free-text `framing` and `angle` instead until their Analysis is rebuilt. See [Reading shot types in visual spans](docs/insights-shot-types.md) for each type's cue and an example.

### Reprocess Library shots

Select shots in **Library**, choose **Advanced → Rebuild Shot Outputs**, then check the outputs to rebuild and confirm the filenames. Both options start checked. Choose **Analysis** alone to rerun all Analysis stages using the existing proxy. Choose **Proxy** alone to regenerate the proxy and keep the transcript and Insights. Media Readiness gates Export until both outputs are ready. Existing tags stay on the shot. A later pass can add a previously removed tag again.

### Several Macs on one Library

Each Mac checks the Library every 10 seconds. It reads the short lists of changes the other Macs keep in the Library's `.shot-manager-changes` folder, then only the shots on them and those being processed. A change made on one Mac shows on the others at their next check. At launch, when the NAS comes back, every 10 minutes, and when you click **Refresh Library**, it checks every shot. That also finds files changed outside Shot Manager, and changes made by a Mac on a version before 0.23. Leave the folder in place; if it is deleted, it is created again.

### Camera recognition

Shot Manager reads device information embedded in each original. Import scans MP4, MOV, MXF, M4V, MTS, M2TS, AVI, MKV, and WebM files, plus WAV, AIFF, and M4A audio.

Audio files, and video files that contain only audio, are clips like any other: set their Camera to W – Audio and their Sequence, Shot and Take to tie them to a take. Their thumbnail is an audio icon, their proxy is black video carrying the audio, and Analysis transcribes them without describing frames. Resolve syncs them to picture by waveform, so the Resolve CSV leaves their timecode to Resolve. When a recorder writes a Broadcast Wave time reference, the recording's subtitles start at that time so they line up in Resolve. Use Notes for handling directions such as "music bed", and set **Key audio** to Dialogue to take a take's dialogue from the recording.

- Sony FX30
- Sony ZV-E10 II
- Apple iPhone
- Comica VM40 wireless microphones, recognised from WAV files named `VM40-TX<n>-<number>.wav` that are 48 kHz 32-bit float. The transmitter (TX1, TX2) is noted in the device evidence.

The preview has two optional controls:

- **Proxy** (top right, off by default) requires FFmpeg and a proxy for the selected shot. It streams the proxy without creating another file. If either is missing, the button stays hidden and the player uses the original.
- **LUT** (top left, on by default) appears for matching Sony S-Log3 or Apple Log footage when its [viewing LUT](resources/README.md) is installed. The LUT works with original and proxy playback and is also used for thumbnails.

Both toggles remember your choice across launches and apply to every shot. They are saved as `previewProxy` and `previewLut` in Shot Manager's `configuration.json` and have no Configuration control. Restart Shot Manager after installing FFmpeg or a LUT. The shot’s proxy is checked when you select it, not during playback.

### Export

Select Library shots and click **Export** beside **Commit** to choose a destination. A yellow review row means the shot is waiting for its proxy or completed Analysis. Ready shots export first. If a waiting shot’s Proxy or Analysis fails, its Export ends with that error and the shot unlocks, so you can click **Retry failed processing** and export it again. When each export starts it uses the latest committed Library metadata.

Export writes only the agent context: the digest, transcripts and frames. To copy the media too, check **Media Delivery** at the end of the Brand, Series and Production row. It is unchecked each time the dialog opens. The two write different folders, described below.

### Media Delivery

With **Media Delivery** checked, an export writes this layout:

```
<export folder>/
  Context/                 for an editing agent
    digest.json            index of every exported take: read this first
    Takes/
      <take>-<version>.json  one take in full: dialogue and clip details
    Transcripts/
      <fingerprint>.json   full transcript with word start and end times, copied unchanged from the Library
    Frames/
      <fingerprint>/
        thumb.jpg          the clip’s chosen thumbnail
        000012345.jpg      one per visual description, named by milliseconds
    Visual/
      <fingerprint>.json   what the picture shows over time, with source timecode
  Media/                   usable files for editing
    <fingerprint>.<ext>    original source
    Proxy/<fingerprint>.mov
    Subtitles/<fingerprint>.srt
    Metadata/              editor-specific data about the media
      resolve-import.csv   clip metadata for DaVinci Resolve
```

Point an agent at the `Context/` folder. It reads `digest.json` first: a small index that states the schema version, export time, reading order and time conventions, and lists every take on one line, with its Scene, Notes, angles, how much is said, warnings, and the `file` that holds the rest. The agent then opens only the take files it is considering.

The digest says whether the folder holds every clip selected for it. `export.complete` is true only when it does. Shot Manager writes the digest when an export starts, after each clip and when the export ends, so a folder that already held a finished export stops saying complete as soon as another starts. `export.sessions` lists the latest export, plus any other that is still running or has clips missing:

| Field | Meaning |
| --- | --- |
| `status` | `running`, `finished` (every clip was tried) or `cancelled` |
| `selected`, `exported` | how many clips the export selected, and how many of those have been exported since |
| `notExported` | the rest, by fingerprint (`clip`) and `originalFilename`. In a finished export these failed |
| `startedAt`, `endedAt` | when it started and ended. `endedAt` is null while it runs |

If Shot Manager quits unexpectedly during an export, that export stays `running` until the next one into the folder marks it `cancelled` with a null `endedAt`. Its missing clips keep `complete` false until they are exported. To leave them out for good, export to a new folder. A digest last written by 0.23.1 or earlier has no `export`, so it can't say whether it is whole.

Takes group exported clips by Production, Sequence, Shot and Take. A take file in `Context/Takes/` holds the take’s angles by Camera, its primary angle, Scene and Notes once (a note that not every angle shares names its angles), dialogue in sentences, and the details of each of its clips under `clips`. A take file is never changed in place: when a take changes, a new file is written, then the index that names it, then the old file is removed. Digests from before 0.23 held everything in `digest.json`; the next export into such a folder converts it.

Dialogue comes from the primary angle (camera A, then Rank, then the longest, never an audio-only clip while the take has picture); other angles add only lines whose wording differs, with a match share for each angle. When clips in a take have Key audio set to Dialogue, the take’s dialogue comes from those clips in full instead. Music is only information for the agent: it never removes words from the digest, and in a take with a Dialogue clip, any words heard on a Music clip are listed too, under that clip’s angle. Clips are keyed by fingerprint and list committed attributes, their take, device, duration, frame rate, resolution, start timecode, audio streams, what each audio track holds and which were transcribed, and Analysis status and warnings. Clips count as angles of one take only when each has a Camera, so set Camera on multicam angles. A clip without a Camera is listed as a take of its own. Recording times never decide this, because camera clocks can be wrong. Times are milliseconds from the clip’s first frame, and each dialogue sentence also gives its source start and end timecode for citing in a script. Visual descriptions are kept apart too: each clip's `paths.visual` names its `Context/Visual/` file, and the reading order tells the agent to open those only for the clips it is choosing between. Paths are relative to the export folder. If a clip fails to export, the digest's `failed` list and warnings name it, so an agent knows it is missing. Exporting more shots into the same folder merges them into the digest by fingerprint. If you delete a clip’s source from `Media/`, the next export removes that clip from the digest and the Resolve CSV, along with its frames, transcript, proxy and subtitles, so the folder always matches what is present. Sound events and tag selection details stay in the Library.

Each clip's `Context/Visual/` file lists its visual spans: a description and shot type, with milliseconds and source timecode. Consecutive samples that describe the same view with the same shot type are merged into one span, so a handheld shot sampled every second doesn't repeat itself. Each visual span links its frame image in `Context/Frames/`: the picture the description was written from, extracted from the proxy at the analysis size (up to 960 px wide) without a viewing LUT. Each clip links its thumbnail. Each frame image records, in a JPEG comment, the proxy and time it came from, so re-exporting a clip keeps the images that still match, extracts only new or changed ones, and removes images for descriptions that no longer exist.

Speech produces a source-aligned subtitle file in `Media/Subtitles/<fingerprint>.srt`. In Resolve, select the original Media Pool clip and choose **AI Tools → Audio Transcription → Import from Subtitles** to attach it. Sources use the full shot fingerprint and their source extension. For DaVinci Resolve, `Media/Metadata/resolve-import.csv` matches shots by the exported source filename in `Media/` and includes a readable Clip Name based on the original camera filename. Exporting into a folder from an earlier version leaves its files and `_metadata.csv` in place and writes the new layout beside them. Choose a new folder for a clean export.

Series and Key audio have their own CSV columns from 0.22. Exporting into an existing folder adds the columns and keeps every earlier row, with the new cells blank until that clip is exported again. If you import with a saved Resolve template, map the two new columns to custom metadata fields once and save the template again.

Media is copied under a hidden temporary name, compared with the Library by size and the same 64 samples as Commit, and only then given its real name. A stopped or failed export never leaves a cut-off file under a real name. When you export again to the same folder, media that already matches is kept, and a damaged file is replaced. A drive that disconnects during a copy can keep a hidden `.partial` file, which is cleared when that clip is copied there again a day or more later.

When importing `Media/Metadata/resolve-import.csv` into Resolve, keep filename and clip start/end timecode matching enabled for rows with **Start TC** and **End TC**. Export reads the original media, including shots already in the Library. If a row has blank timing fields or you have overridden its timecode in Resolve, use filename matching alone.

Use the first merge option to import populated cells and preserve existing values for blank cells. Choose the second option when blank cells should clear those fields in Resolve.

### Context export

To draft a script before copying any media, select the shots you might use in **Library**, click **Export**, and leave **Media Delivery** unchecked. Choose a folder of its own, such as `/Volumes/NAS/media/productions/2026-12-16_OWMO_new-studio-space/context/`. Shot Manager writes straight into that folder, with no `Context/` folder inside it: `digest.json`, `Takes/`, `Transcripts/`, `Visual/` and `Frames/`. A Context folder exported by 0.17 or earlier keeps its `Context/` folder and is updated there. It doesn't copy sources or proxies, and it doesn't write subtitles or the Resolve CSV. The digest's `contents` is `context`, and each clip's `paths.media`, `paths.proxy` and `paths.subtitles` are null. Shots still wait for their proxy and completed Analysis, because frames come from the Library proxy. Exporting more shots into the same Context folder merges them by fingerprint and keeps every earlier clip. If you delete a clip's transcript, the next export drops that clip instead. A Context folder and a folder with media are kept apart: neither kind of export writes into the other, and the dialog says which one the chosen folder holds.
