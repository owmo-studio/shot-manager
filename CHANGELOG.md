# Changelog

## 1.6.0-rc.4 - 2026-12-04

- The Transcript Analysis bars fill from left to right, then clear from left to right on each cycle.

## 1.6.0-rc.3 - 2026-12-04

- Transcript Analysis shows a moving yellow bar in the local Processing Queue and a moving white bar along the bottom of the shot thumbnail.

## 1.6.0-rc.2 - 2026-12-04

- A four-point sparkle now marks pending and completed analysis on Library thumbnails.

## 1.6.0-rc.1 - 2026-12-04

- Workers can use local Ollama to add searchable tags to new and existing speech transcripts. The brain icon on each Library shot shows analysis progress and lets you retry a failed analysis. Export is available as soon as the media is ready. [Worker setup](README.md#install)
- Library text search matches singular and plural terms that differ by a trailing `s`.
- The inspector shows three lines of Notes and two rows of Tags. The default window height leaves room for Clear and Revert below the tags.

## 1.5.1 - 2026-12-02

- **Reprocess Shots** lets you clear proxies, transcripts, or both. Both options start checked. The dialog counts the shots cleared and closes when the operation finishes. You can reprocess the shot open in the preview player.
- Workers skip standalone bracketed sound descriptions before checking cue timing and keep cues containing dialogue. A shot with only sound descriptions becomes media ready once its proxy is available. Export skips the SRT for that shot.
- A red Library card marks a shot that needs attention. The bottom-left status counts affected shots across the Library, including those hidden by filters.
- Refresh rechecks missing transcripts and shared queue records while Workers catch up. After bulk reprocessing on two Macs, the attention count can still appear briefly while their views sync.
- Clear Cache can restart the backend promptly when a Library request finishes during shutdown.

## 1.5.0 - 2026-12-02

### Added

- Workers can transcribe English speech from Library originals alongside proxy generation. Each shot becomes media ready once it has a proxy and a transcript or a completed no-transcript result.
- Export writes source-aligned SRT files for speech, including supported variable-frame-rate footage. In DaVinci Resolve, attach the SRT to its Media Pool clip with **AI Tools → Audio Transcription → Import from Subtitles**.
- **Advanced → Reprocess Shots** replaces **Re-Encode Proxies**. Confirm the shots to clear their proxy and transcript results. Any available Worker can rebuild them, including after an offline reset.

### Changed

- The Library card shows separate proxy and caption indicators. The readiness dot turns yellow during processing and green during Export. When another Mac finishes a result for a queued Export, its progress bar clears as soon as the exporting Mac verifies the result.
- Shots with no audio stream, no recognized words, or only `[BLANK_AUDIO]` can finish processing and export. Marker-only results require no word timing. Re-exporting these shots preserves an existing subtitle in the destination.
- Export checks the original and proxy directly on SMB Libraries. If either changes after review, the error identifies the affected file and what changed.

### Upgrading from 1.4.0

Update each Mac sharing the Library. Existing proxies are reused. On each Mac that will transcribe, install the Homebrew `whisper.cpp` CLI and the English `small.en` model, then enable Worker Mode. The Worker picks up Library shots missing a transcript, and queued Exports proceed once both results are ready. [Installation instructions](README.md#install)

## 1.4.0 - 2026-12-01

### Added

- **Worker Mode** lets one or more Macs generate missing proxies from a shared Library. Each worker claims a shot while it encodes. Other Macs show its progress, and turning Worker Mode off releases the shot.
- The **Film menu bar icon** keeps Shot Manager available while its window is hidden. Close the window or press **Command–Q** to hide it. Choose **Exit** or **Quit Shot Manager** to quit. Enable **Start with main window hidden** in Configuration to launch in the background.
- **Session diagnostics** beside the status indicator lets you inspect, copy, or clear errors from the current session.

### Changed

- **Commit** publishes the original, thumbnail, and metadata without waiting for a proxy. Once a shot appears in the Library, its source can be ejected even if every worker is offline.
- **Export** sits beside Commit in the Library. Ready shots export first. Shots waiting for proxies stay queued and use the latest committed metadata when their export starts.
- Use **Eject** to leave a shot out of Import. Previously skipped shots are included again, with their saved edits preserved. The inspector’s **Stop** button cancels queued or active Commits and Exports for the selected shots.
- **Clear Cache** keeps Configuration open so you can change or clear the Library before refreshing.
- macOS builds include a drag-to-Applications DMG and the Film application icon.

### Upgrading from 1.3.1

The first time this version reads your local shot drafts, it migrates them to a new format. To keep the option of returning to 1.3.1 with those drafts, quit Shot Manager and back up the local `Shot Manager Cache/metadata.json` file before upgrading. This migration only affects local drafts and receipts.

## 1.3.1 - 2026-11-26

### Fixed

- After reconnecting an SMB Library, **Refresh** shows clips with staged replacement proxies as **Update** again. This also recovers matching proxies encoded with 1.3.0 so you can commit them without re-encoding.

## 1.3.0 - 2026-11-25

### Added

- **Advanced → Re-Encode Proxies** regenerates proxies for selected Library clips. Review the selection, encode from the Library originals into the local cache, then choose **Commit** to replace the published proxies or **Revert** to discard the replacements.

### Changed

- DaVinci Resolve exports include `Start TC` and `End TC` when source timing is available, so clips can match with Resolve’s default metadata import settings. Re-exporting preserves existing CSV rows.
- **Open Resources Folder** and **Clean Orphaned Data** are now in the **Advanced** menu.

### Fixed

- Newly encoded proxies preserve source timecode and drop-frame counting, including embedded Sony camera timecode.
- Proxy encoding preserves source color levels, gamut, and gamma more accurately, including Sony S-Log3 and Apple Log footage.

## 1.2.0 - 2026-11-24

### Changed

- Export uses the full clip fingerprint for source and proxy filenames. The DaVinci Resolve CSV matches the exported filenames and keeps the original camera filename stem in `Clip Name`.
- Re-exporting to a folder from an earlier version preserves its existing media and CSV rows.

## 1.1.0 - 2026-11-23

### Added

- **Clean Orphaned Data...** in the Shot Manager menu. Review files left by incomplete Commits, keep individual files, and confirm deletion of the rest.

## 1.0.0 - 2026-11-23

- First release of Shot Manager for macOS.
