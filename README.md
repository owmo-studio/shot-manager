# Shot Manager

Shot Manager is a macOS app for organizing footage in a local or NAS Library and exporting selected shots for editing.

`This project is developed using OpenAI Codex; use it at your own risk!`

## Requirements

- To run Shot Manager: macOS, FFmpeg, and FFprobe. Proxy encoding requires the `prores_ks` encoder and the scale filter’s `reset_sar` option.
- To develop or package the app: Node.js 22.12 or later with npm.

After cloning the repository, run `npm ci` to install its dependencies.

## Development

`npm run dev`

## Package

`npm run package`

## Install

Open the DMG in `release/` and drag Shot Manager onto the Applications shortcut.

## Usage

### Import & Commit media

1. In **Configuration**, choose a Library folder on a local drive or mounted NAS and click **Save**.
2. In **Import**, drop video files or folders and add any metadata you want. Shot Manager inspects the originals and prepares thumbnails.
3. Select shots and click **Commit**. With no selection, Commit reviews all eligible shots in the current view. Eject a shot to remove it from Import.

Commit copies the full-resolution video as-is and leaves the original in place. Each shot gets a sampled SHA-256 fingerprint (`<id>`) that identifies its files in the Library folder.

```text
<id>.source.<ext>     Original video in its recorded format
<id>.proxy.mov        Worker-generated ProRes 422 Proxy, up to 1280 pixels on the long edge
<id>.thumb.jpg        Selected thumbnail
<id>.metadata.json    Original filename, technical details, and your shot attributes
```

Shot Manager writes the JSON after the source and thumbnail transfers succeed. After the receipt is saved, the shot leaves Import and appears in Library. You can then eject the source, even with every worker offline.

### Menu bar

Close the main window or press **Command–Q** to hide it. Processing, Commits, and Exports continue in the background. Use the Shot Manager menu bar icon to show or hide the window. To quit, choose **Exit** from the icon or **Quit Shot Manager** from the application menu. Enable **Start with main window hidden** in Configuration to open directly in the menu bar on future launches.

### Worker Mode

Enable **Worker Mode** using the switch beside Processing on each Mac you want to encode proxies. Leave Shot Manager running on the worker with the same Library selected. Each instance checks the Library every ten seconds. A worker picks up missing proxies, including footage committed while it was offline. A shared claim expires after 90 seconds without renewal, allowing another worker to take over.

Turn Worker Mode off to stop this Mac’s encode and release its claim. Remote progress has a striped fill. Open **Session diagnostics** beside the application status to inspect, copy, or clear errors from this launch.

Library cards show no icon before processing is queued, an empty ring while waiting, a spinning ring while claimed, and a filled ring when the proxy is published. Hover over a red exclamation for the error. Processing resumes on a subsequent scan when the problem clears. You can edit metadata during processing.

### Re-encode Library proxies

Select one or more shots in **Library**, choose **Advanced → Re-Encode Proxies**, and review the filenames. Use **×** to exclude a shot or **−** to restore it, then click **Re-Encode**. Shot Manager reads each Library original and encodes a replacement in the managed Cache. The shot card turns yellow when the replacement is ready to commit. Choose **Commit** to replace the published proxy, or **Revert** to discard the replacement and restore the shot’s Library edits.

### Camera recognition

Shot Manager reads device information embedded in each original. Import scans MP4, MOV, MXF, M4V, MTS, M2TS, AVI, MKV, and WebM files.

- Sony FX30
- Sony ZV-E10 II
- Apple iPhone

Optional Sony S-Log3 and Apple Log viewing LUTs apply to previews and thumbnails. To install one, choose **Advanced → Open Resources Folder** in the macOS menu bar, copy the file into `LUT/`, then reselect the shot. [Supported LUTs and required filenames](resources/README.md)

### Export

Select Library shots and click **Export** beside **Commit** to choose a destination. A yellow review row indicates a pending proxy. Ready shots go first, and waiting shots receive processing priority. When each export starts it uses the latest committed Library metadata. Sources use the full shot fingerprint and their source extension, and matching proxies use `Proxy/<fingerprint>.mov`. For DaVinci Resolve, `_metadata.csv` matches shots by the exported source filename and includes a readable Clip Name based on the original camera filename. Re-exporting into a folder with files under the previous naming scheme keeps those files and their CSV rows.

When importing `_metadata.csv` into Resolve, keep filename and clip start/end timecode matching enabled for rows with **Start TC** and **End TC**. Export reads the original media, including shots already in the Library. If a row has blank timing fields or you have overridden its timecode in Resolve, use filename matching alone.

Use the first merge option to import populated cells and preserve existing values for blank cells. Choose the second option when blank cells should clear those fields in Resolve.
