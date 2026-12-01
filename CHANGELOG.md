# Changelog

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
