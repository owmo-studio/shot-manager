# Changelog

Versions use the pre-1.0 numbering adopted at 0.7.0. Earlier builds and commit messages may show the original 1.x labels. Release candidates listed below were local test builds.

## 0.7.0 - 2026-12-09

- Workers analyze each shot’s proxy for dialogue, sounds and visual observations. Exports include timestamped Insights with framing and angle, subtitles where speech is present, and metadata for editing. Completed RC26 and RC27 analyses do not need a rebuild.
- Library metadata now includes Sequence, Shot, Take, standardized Camera roles and a clip-specific Rank. Notes are direction for the editor rather than search terms.
- Media Readiness tracks Proxy and Analysis. Failed jobs can be retried without rebuilding successful shots; **Rebuild Shot Outputs** lets you regenerate Proxy or Analysis separately.

## 0.7.0-rc.27 - 2026-12-08

- Doubles the pixel-difference thresholds for new visual analysis, keeping half-second preview checks and at most one representative per second. Completed RC26 Insights and valid visual checkpoints remain usable without a rebuild.

## 0.7.0-rc.26 - 2026-12-08

- Adds free-text framing and angle to each newly analyzed visual observation and its export, without adding a model pass or changing search tags. Completed older Insights remain exportable.
- Retries replace visual checkpoints with invalid timestamps or sampled spans instead of reusing evidence that cannot be exported.

## 0.7.0-rc.25 - 2026-12-08

- Introduces Sequence, Shot, Take, Camera roles and clip-specific Rank across Import, Library and Export. Notes remain editor direction and no longer match search. Includes the offline metadata migration for RC24 Libraries and Mac profiles.

## 0.7.0-rc.24 - 2026-12-08

- During motion, Ollama analyzes at most one representative frame per second. Half-second preview checks and original observation timestamps are retained. Completed visual checkpoints from RC23 can still be reused.

## 0.7.0-rc.23 - 2026-12-08

- If an SMB share reports the wrong size for a staged Analysis checkpoint, the Worker checks its actual bytes and SHA-256 before publishing. Empty, truncated, replaced, or mismatched files are not accepted by this fallback.
- A frame description that hits the output limit gets one larger-budget retry. Library refresh rechecks a just-listed metadata file once if it briefly appears missing on SMB.

## 0.7.0-rc.22 - 2026-12-08

- Commit saves the source's embedded metadata snapshot, including audio stream details. Library shows the same sections as Import without reopening the video, with the Library record shown separately. Existing shots can be backfilled without rebuilding Proxy or Analysis.

## 0.7.0-rc.21 - 2026-12-08

- Visual analysis checks the proxy twice per second. Ollama describes the middle sampled frame of each similar run; Insights records the frame time and the span of similar samples. Previews stay in memory, and extracted JPEGs stay in Worker-local scratch.
- A Worker retries a timed-out processing claim renewal once while its confirmed lease is still valid and reports the record operation if it fails.

## 0.7.0-rc.20 - 2026-12-07

- Failed Proxy or Insights jobs leave their task icon dim and show one retry button on Media Readiness. Refresh Library and Refresh Processing requeue failed jobs across the Library, including when the local Worker is off. Ordinary scans do not retry failures.

## 0.7.0-rc.19 - 2026-12-07

- Analysis preserves the five-second frame sampling interval on long clips, handles coincident Whisper cue times, and retries tag selection once if the text model hits its output limit.
- Workers handle transient NAS contention when saving Analysis checkpoints and processing records. A failed claim renewal now reports the reason, and brief delays in location checks no longer immediately warn.
- Thumbnail processing icons and the filled Media Readiness indicator have softer shadows for contrast. Full Worker setup removes obsolete Shot Manager models after verifying the required set; optional LUTs are unchanged.

## 0.7.0-rc.18 - 2026-12-07

- Worker setup uses your selected `python3` and records its path for sound analysis. A failed Python check offers Homebrew Python as an optional fallback.

## 0.7.0-rc.17 - 2026-12-07

- Worker setup uses Homebrew’s Python even when a shell selects a different interpreter through pyenv.

## 0.7.0-rc.16 - 2026-12-07

- The Worker setup popup gives each Terminal command its own copy button. Diagnostics includes the detailed list of missing tools and models.

## 0.7.0-rc.15 - 2026-12-07

- The installed app includes the Worker model setup script. The Worker warning gives a Terminal command for the running app and its resource folder.

## 0.7.0-rc.14 - 2026-12-07

- **Advanced → Rebuild Shot Outputs** lets you rebuild Proxy, Analysis, or both for the selected Library shots. A proxy-only rebuild preserves the shot’s transcript and Insights.

## 0.7.0-rc.13 - 2026-12-06

- Right-click an editable shot attribute label and choose Clear to empty that field for the selected shots. Library edits can be reviewed and committed as usual.

## 0.7.0-rc.12 - 2026-12-06

- Dialogue, sound and visual observations nominate search terms separately. The existing local Ollama text model judges them against their cited evidence and selects up to ten entries before splitting. Insights include grades and evidence references for selected and rejected terms.

## 0.7.0-rc.11 - 2026-12-06

- Restored the 6-pixel thumbnail progress bar along the bottom edge, below the Group and Camera labels. The upper-right icons identify whether Proxy or Insights is running.
- Active Processing uses orange on the thumbnail, footer progress bar, and Media Readiness dot.

## 0.7.0-rc.10 - 2026-12-06

- Each thumbnail shows a single full-width progress bar for the active task. Proxy and Analysis each use their own 0–100% scale. The footer continues to show overall shot progress.
- Proxy and Insights share the upper-right corner. Active Processing bars and the active Media Readiness dot are magenta.
- The footer displays Processing, Exports, and Commits from left to right.

## 0.7.0-rc.9 - 2026-12-06

- Processing shows the queued Library count with Worker Mode off. Its Stop control appears when the local Worker has work to stop.

## 0.7.0-rc.8 - 2026-12-06

- A queued Export follows transcript replacements during Analysis and pins the final transcript after Analysis completes.
- Media Readiness validates the timestamps and evidence references in completed Insights before Export.
- The Worker setup warning includes the dependency and model installation commands.

## 0.7.0-rc.7 - 2026-12-06

- Library thumbnails show separate Proxy and Insights progress bars while a Worker processes a shot. The bottom Processing bar shows overall shot progress, with half allocated to Proxy and half to Insights.

## 0.7.0-rc.6 - 2026-12-06

- Publishing Analysis tags in the background keeps a clean Library shot neutral while the local draft refreshes.
- The preview shows the original without a warning when no viewing LUT matches, with the LUT control hidden.

## 0.7.0-rc.5 - 2026-12-06

- Analysis asks for individual English search words an editor would use to find a shot. The tagging prompt prioritizes distinctive subjects, actions, equipment, dialogue topics, and sounds, and asks the model to avoid hyphenated terms.

## 0.7.0-rc.4 - 2026-12-06

- Processing shows the Library’s queued and running jobs even with Worker Mode off or paused.
- Worker Mode switches on immediately while checking the full installation. A failed check turns it off, reports the missing requirements, and leaves the jobs queued.

## 0.7.0-rc.3 - 2026-12-06

- The Processing header shows the total task count throughout Analysis. The Worker Mode switch highlights on hover when available and reports when it is busy applying a change.

## 0.7.0-rc.2 - 2026-12-05

- Preserve newly published Analysis tags when a shot has pending edits or a reviewed Commit. Explicit tag removals still take effect.
- Keep the app available during Worker model checks at startup. Report the cause of sound-model loading failures in Worker diagnostics.
- Retry can recover a missing Insights or transcript file after a previously completed Analysis.

## 0.7.0-rc.1 - 2026-12-05

- Each shot gets a FIFO Proxy job followed by a single Analysis claim. Analysis records timed dialogue, sound events and visual observations, and merges up to eight search tags into the current shot metadata.
- Media Readiness gates Export. A completed shot exports its Insights JSON and, for spoken dialogue, source-aligned subtitles. Failed stages can be retried using saved checkpoints. Reprocess rebuilds the proxy and all Analysis stages.
- Worker Mode checks encoding and analysis dependencies at enable time. An encoding-only Mac can share the Library with a full Analysis Worker. [Worker installation](README.md#requirements)

- Workers now clean up their own temporary queue files when a queue record fails to save, including when a NAS refuses the final rename.

## 0.6.1 - 2026-12-04

- The Insights star now appears when transcript analysis confirms tags. Queued shots, empty results, and older unconfirmed results leave the thumbnail clear. A spinner shows analysis in progress. Click the red **!** on a failed shot to retry.
- When Worker Mode starts, **Session diagnostics** shows install commands for missing FFmpeg, FFprobe, whisper-cli, the English Whisper model, Ollama, and its tagging model. The Processing Queue continues to list missing media and transcription requirements.

## 0.6.0 - 2026-12-04

- Workers use local Ollama to suggest up to eight entries from each new or existing speech transcript. Shot Manager splits compound entries into searchable tags and saves new tags alongside your own. You can edit or remove them at any time. [Worker setup](README.md#install)
- A four-point sparkle shows analysis readiness on each Library thumbnail. During analysis, a white bar moves across the shot and a yellow bar moves in the local Worker’s Processing Queue. Click a red **!** to retry. Export is available as soon as the media is ready.
- Library search matches singular and plural terms that differ by a trailing `s`.
- The inspector shows three lines of Notes and two rows of Tags. The taller default window leaves room for Clear and Revert.

## 0.5.1 - 2026-12-02

- **Reprocess Shots** lets you clear proxies, transcripts, or both. Both options start checked. The dialog counts the shots cleared and closes when the operation finishes. You can reprocess the shot open in the preview player.
- Workers skip standalone bracketed sound descriptions before checking cue timing and keep cues containing dialogue. A shot with only sound descriptions becomes media ready once its proxy is available. Export skips the SRT for that shot.
- A red Library card marks a shot that needs attention. The bottom-left status counts affected shots across the Library, including those hidden by filters.
- Refresh rechecks missing transcripts and shared queue records while Workers catch up. After bulk reprocessing on two Macs, the attention count can still appear briefly while their views sync.
- Clear Cache can restart the backend promptly when a Library request finishes during shutdown.

## 0.5.0 - 2026-12-02

### Added

- Workers can transcribe English speech from Library originals alongside proxy generation. Each shot becomes media ready once it has a proxy and a transcript or a completed no-transcript result.
- Export writes source-aligned SRT files for speech, including supported variable-frame-rate footage. In DaVinci Resolve, attach the SRT to its Media Pool clip with **AI Tools → Audio Transcription → Import from Subtitles**.
- **Advanced → Reprocess Shots** replaces **Re-Encode Proxies**. Confirm the shots to clear their proxy and transcript results. Any available Worker can rebuild them, including after an offline reset.

### Changed

- The Library card shows separate proxy and caption indicators. The readiness dot turns yellow during processing and green during Export. When another Mac finishes a result for a queued Export, its progress bar clears as soon as the exporting Mac verifies the result.
- Shots with no audio stream, no recognized words, or only `[BLANK_AUDIO]` can finish processing and export. Marker-only results require no word timing. Re-exporting these shots preserves an existing subtitle in the destination.
- Export checks the original and proxy directly on SMB Libraries. If either changes after review, the error identifies the affected file and what changed.

### Upgrading from 0.4.0

Update each Mac sharing the Library. Existing proxies are reused. On each Mac that will transcribe, install the Homebrew `whisper.cpp` CLI and the English `small.en` model, then enable Worker Mode. The Worker picks up Library shots missing a transcript, and queued Exports proceed once both results are ready. [Installation instructions](README.md#install)

## 0.4.0 - 2026-12-01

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

### Upgrading from 0.3.1

The first time this version reads your local shot drafts, it migrates them to a new format. To keep the option of returning to 0.3.1 with those drafts, quit Shot Manager and back up the local `Shot Manager Cache/metadata.json` file before upgrading. This migration only affects local drafts and receipts.

## 0.3.1 - 2026-11-26

### Fixed

- After reconnecting an SMB Library, **Refresh** shows clips with staged replacement proxies as **Update** again. This also recovers matching proxies encoded with 0.3.0 so you can commit them without re-encoding.

## 0.3.0 - 2026-11-25

### Added

- **Advanced → Re-Encode Proxies** regenerates proxies for selected Library clips. Review the selection, encode from the Library originals into the local cache, then choose **Commit** to replace the published proxies or **Revert** to discard the replacements.

### Changed

- DaVinci Resolve exports include `Start TC` and `End TC` when source timing is available, so clips can match with Resolve’s default metadata import settings. Re-exporting preserves existing CSV rows.
- **Open Resources Folder** and **Clean Orphaned Data** are now in the **Advanced** menu.

### Fixed

- Newly encoded proxies preserve source timecode and drop-frame counting, including embedded Sony camera timecode.
- Proxy encoding preserves source color levels, gamut, and gamma more accurately, including Sony S-Log3 and Apple Log footage.

## 0.2.0 - 2026-11-24

### Changed

- Export uses the full clip fingerprint for source and proxy filenames. The DaVinci Resolve CSV matches the exported filenames and keeps the original camera filename stem in `Clip Name`.
- Re-exporting to a folder from an earlier version preserves its existing media and CSV rows.

## 0.1.0 - 2026-11-23

### Added

- **Clean Orphaned Data...** in the Shot Manager menu. Review files left by incomplete Commits, keep individual files, and confirm deletion of the rest.

## 0.0.0 - 2026-11-23

- First release of Shot Manager for macOS.
