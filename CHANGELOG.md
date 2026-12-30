# Changelog

Versions use the pre-1.0 numbering adopted at 0.7.0. Earlier builds and commit messages may show the original 1.x labels.

## 0.23.2 - 2026-12-29

- **One Export button, with a Media Delivery checkbox.** It replaces the separate **Context** and **Export** buttons. Unchecked, which it is each time the dialog opens, Export writes only the agent files, as **Context** did. Check **Media Delivery** to copy source and proxy media too, as **Export** did. The files each kind writes are laid out as before, and the dialog says so if the chosen folder already holds the other kind.
- **The digest says whether an export finished.** `digest.json` has a new top-level `export` field. `export.complete` is true only when the folder holds every clip selected for it, and `export.sessions` lists each export's status and the clips it hasn't exported. The digest is written before the first clip, so a folder stops saying complete as soon as another export into it starts. If Shot Manager quits partway, the export stays `running` until the next one into that folder marks it `cancelled`. `schemaVersion` is still 6. A digest last written by 0.23.1 or earlier has no `export` field, so treat its completeness as unknown.

## 0.23.1 - 2026-12-29

- **An empty window repairs itself.** If macOS ends the process that draws the main window, Shot Manager reloads the window, or replaces it with one of the same size and place if that fails. After three tries in 10 minutes it stops, and an open window asks whether to try again. A hidden window stays hidden, processing carries on throughout, and Session diagnostics has the reason.
- **Find shots with no Series or Production.** Those filters list **No Series Set** and **No Production Set** first when any shot has the field blank.

## 0.23.0 - 2026-12-22

- **Update every Mac together.** An older version rejects a transcript whose main speech is not on track 1, and its Library changes reach the other Macs only at their 10-minute full check.
- **The agent digest is an index with one file per take.** `Context/digest.json` (schema version 6) lists the takes, and each take is its own file in `Context/Takes/`. Agent scripts written for the earlier digest must be updated first.
- **Exports are faster.** Media is copied directly instead of with rsync, and each clip checks the mounted volume far less often. Every copy is compared with the Library by size and 64 samples before it gets its real name, so a cancelled or failed export leaves the previous file as it was. Exporting again replaces a damaged file even if its size and date match. Commit still uses rsync.
- **Speech is found on every audio track.** Analysis skips a safety copy and transcribes any other track with its own speech. The digest and Inspector mark those lines with their track. Subtitles and tags still come from the main track. Rebuild Analysis on earlier clips to check their other tracks.
- **Library checks between Macs cost less.** Each Mac lists the shots it changed in `.shot-manager-changes/` in the Library, and the 10-second check reads only those and the shots being processed. Every shot is still checked at launch, on reconnection, every 10 minutes and on Refresh.
- **Exports no longer fail with "Exported frames changed after review"** because of the order in which frames finished writing.
- **The "clips have no Brand" notice appears once,** not once per clip.

## 0.22.0 - 2026-12-22

- **Commit checks each Library copy against its original.** After copying, it compares the file size and 64 samples spread across the file, reading a network Library from the server rather than this Mac's memory. A copy that doesn't match is never committed, the card shows an error, and committing again replaces it. Shot fingerprints are unchanged.
- **One bad shot no longer blocks a Commit.** A shot that can't be read is listed in the Commit pop-up in red with a **Skip** flag, and the others are committed. Its card shows an error, and Session diagnostics has the reason.
- **Filter by Series.** A Series drop-down sits between Brand and Production in the filters. Text search is unchanged.
- **Series and Key audio are in the Resolve CSV.** Each has its own column. Exporting into an existing folder adds the columns and keeps earlier rows. If you import with a saved Resolve template, map the two new columns once.
- **Scene survives in older Resolve CSVs.** Merging into a CSV exported by 0.17 or earlier with Identity and Project columns blanked the Scene of rows that weren't exported again. They now keep it.
- **Music never removes dialogue from the agent digest.** Music is only information for the agent. A take reads the same with or without it, and in a take with a Dialogue clip, words heard on a Music clip are listed too, under that clip's angle. This replaces the rule from 0.20.0 that left Music clips out of dialogue and angle differences.
- **An Export stops waiting when Proxy or Analysis fails.** That clip's Export ends with the reason and the clip unlocks, so you can retry the failed processing and export again. Other clips carry on.
- **Loading cards animate only while they're on screen.** Cards scrolled out of view no longer use power for their loading animation.

## 0.21.2 - 2026-12-22

- **A frame past the end of a proxy no longer costs a clip its other frame images.** ffmpeg 9 reports an error for a described frame past the last picture, where earlier versions reported nothing, so an Export left out every new frame image for that clip. It now leaves out only that frame, with a warning, as 0.20.2 intended.
- **The Dock icon no longer stays behind when you hide the window right after showing it.** macOS needs a second between showing and hiding the icon, so Shot Manager now asks again until it's gone.

## 0.21.1 - 2026-12-22

- **The export calls clips angles only when their Camera labels say so.** A clip without a Camera is now a take of its own in the agent digest, even when other clips with its Shot and Take have one. Before, one Camera in a Shot and Take made every clip in it an angle, and clips with no Camera at all were angles when their recordings overlapped. Recording times no longer decide it, so a wrong camera clock can't join clips. Set Camera on each angle of a multicam take.
- **The digest explains repeated Cameras and camera clocks.** It tells the agent that `A-2` is another clip from Camera A rather than another view, and that recording times are only for ordering clips.

## 0.21.0 - 2026-12-22

- **The Take label turns red when a Take looks wrong.** It checks the selected clips against others of the same Production, Sequence and Shot, in Import and the Library, for a Camera used twice in one take, a skipped take number, or a missing Take when other clips are numbered. Clips with no Camera are compared by recognized device. Separately recorded audio can repeat in a take. Session diagnostics says why, and drops the entry when the clip's Take looks right again. Nothing is changed for you, and Commit and Export are not affected.

## 0.20.3 - 2026-12-19

- **The Exports bar is back to a plain bar and count.** It no longer names the step beside the count. It still fills as each frame image is checked, read and written.

## 0.20.2 - 2026-12-19

- **Exports show what they are doing.** The Exports bar moves as each frame image is checked, read and written, and names the step beside the count, such as "Reading frames 120 of 282". An Export with media moves through copying media first.
- **Re-exporting a clip keeps frame images that haven't changed.** Each exported frame image records, in a JPEG comment, the Library proxy and time it came from. A later Export into the same folder keeps the images that still match and extracts only new or changed ones. Images exported by 0.20.0 or earlier are extracted once more to gain the record.
- **Frame images are read in one pass when that's faster.** When a clip has many described frames close together, one ffmpeg pass reads the proxy and picks every frame, instead of opening the proxy once per frame. Frames far apart are still seeked, two at a time. Both pick the same pictures. A described frame past the end of the proxy now leaves only that image out, with a warning, instead of every image.

## 0.20.1 - 2026-12-19

- **Hiding the window also hides the Dock icon.** Hide Window, closing the window or Command–Q leaves only the menu bar icon, and Show Window brings the Dock icon back. With Hide on Launch on, the app starts out of the Dock too.

## 0.20.0 - 2026-12-18

- **Primary audio becomes Key audio.** The toggle beside Camera is now a drop-down of the same size with three choices: Not key audio, Dialogue (a speaking icon) and Music (a note). Any number of clips in a take can be key audio, such as a lavalier for dialogue and a second camera or WAV recording of the instruments.
- **Primary audio carries over as Dialogue.** Library records, drafts and earlier digests that marked a clip as primary audio read as Dialogue, so nothing needs re-marking, and committed clips stay committed. A Library record is rewritten with the new name the next time it is committed.
- **Agent digests use key audio (schema version 5).** Each clip's `attributes.keyAudio` is `dialogue`, `music` or null, and each take's `keyAudio` lists its dialogue and music clips in place of `primaryAudio`. `conventions.keyAudio` tells the agent to derive context from every key clip, take the transcript and script only from dialogue clips, listen to music clips for timing and what is being played, and treat other clips' audio as safe to ignore. Music clips are left out of a take's dialogue and angle differences.

## 0.19.8 - 2026-12-18

- **The preview's LUT toggle is remembered across launches too.** Like Proxy, it is one global setting for every shot, saved with Shot Manager's other settings, with no control in Configuration. It still defaults to on.

## 0.19.7 - 2026-12-18

- **The preview's Proxy toggle is remembered across launches.** It is one global setting for every shot, saved with Shot Manager's other settings rather than per session. It has no control in Configuration. A proxy that fails to play falls back to the original without changing the saved choice.

## 0.19.6 - 2026-12-18

- **Camera S reads S — Screen.** It covers screen or game capture, such as a desktop recording or gameplay, in place of "Screen recording".
- **The inspector's second row reads Role, Camera, Rank.** Role now comes before Camera.
- **Agent Context digests explain the cameras.** `conventions.cameras` names each camera letter and says how to use it, including S as screen or game capture.

## 0.19.5 - 2026-12-18

- **Export and Context share one dialog.** The Export dialog now ends with two buttons: **Context** exports only the agent context (digest, transcripts and frames), and **Export** exports media with it. Hover either one for a one-line description. When a folder suits only one of them, such as a folder that already holds an Export with media, the other button is disabled and the dialog says why.
- **Advanced → Export Agent Context is removed.** Use **Context** in the Export dialog instead.

## 0.19.4 - 2026-12-18

- The menu bar icon's first item reads **Show Window** or **Hide Window**, in place of **Show** or **Hide**.

## 0.19.3 - 2026-12-17

- **Agent Context exports no longer ask for a Shot List.** The digest drops its `shot-list.json` instructions, since agents now read media straight from the NAS. A file an agent writes into the Context folder is still left alone.
- **Advanced → Select by Shot List is removed.** Advanced → Export Agent Context stays.

## 0.19.2 - 2026-12-17

- Dropdowns draw their own chevron, inset from the right edge to match the other field controls.
- The menu bar icon's items read **Show** or **Hide**, and **Hide on Launch** (formerly Start Hidden).
- The inspector's Brand, Series and Production fields drop their × button. Right-click the field's label and choose Clear instead.
- Configuration's Brand menu drops down below the field instead of opening over it.

## 0.19.1 - 2026-12-17

- **Configuration cleans up one Brand at a time.** Pick a Brand from the dropdown to see its key and its Series and Productions in two fixed-height lists, as before 0.19. "No Brand" lists those of no Brand. Remove one with ×, or remove the Brand with **Remove Brand…**, which asks first and takes its Series and Productions with it. One that also belongs to another Brand stays there. Nothing changes on any shot until Save, and the window no longer grows with the number of Brands.
- The shot inspector's Brand picker and the Export dialog show each Brand by name, without its key.
- Shorter messages that fit on one line: empty pickers say "Type to add", and the Revert, Clear, Stop, Worker setup, Rebuild, Export and Shot List dialogs say less.

## 0.19.0 - 2026-12-17

- **A Brand's key comes from its name.** The four-letter code is gone. Each Brand's key is its name in lowercase, with each run of spaces and dashes turned into one dash and none at the ends, so "OWMO Studio" has the key `owmo-studio`. Renaming a Brand changes its key with it. A new Brand name may use only letters, numbers, spaces and dashes, and two Brands whose keys would match are refused. Configuration and the export dialogs show each key. A Brand named before 0.19 with other characters still works, shows "No key", and gets a digest warning until it is renamed.
- **Changing a shot's Brand keeps its Series and Production.** A Series or Production can now belong to more than one Brand. When a shot gets a new Brand, its Series and Production stay, and they are added to that Brand if they weren't already. Picking a Production or Series that belongs to only one Brand still fills in that Brand on a shot that has none.
- **Configuration groups Series and Productions by Brand.** The Brands list shows each Brand and its key. Below it, each Brand has a section with its Series and Productions, followed by No Brand for those of no Brand. Removing an entry from a Brand's section clears it from that Brand's shots only, and an entry that no Brand or shot uses any more is removed. The dropdowns that reassigned parents are gone.
- **Agent Context digests move to schema version 4.** `primary.brand` and `brands` give each Brand's `key` in place of its `code`, and each `series` and `productions` entry lists `brands`, every Brand it belongs to, in place of a single `brand`. Updating an older export rewrites these fields.
- Saved options move to the new links the first time 0.19 opens: each Series and Production keeps its Brand, the Brands its shots use are added, and stored codes are dropped. "Mixed Brands" no longer appears, because such a Production now belongs to each of its Brands.

## 0.18.0 - 2026-12-16

- **Identity is now Brand, and Project is now Production.** A Production is the one video the footage is for. The inspector, Configuration, the filters, the Export dialogs and the Resolve CSV use the new names, and every Brand keeps its four-letter code, Series and Productions.
- **Stored data uses the `brand` and `production` keys.** Each clip's Library metadata names `brand` and `production` instead of `identity` and `project`. Saved options, codes and links move to the new names the first time 0.18 opens. A Library file that still uses the old keys is read correctly and saved with the new ones on its next change. 0.17 and earlier cannot read the new keys, so update every Mac that opens the Library.
- **Agent Context digests move to schema version 3.** `attributes.brand`, `attributes.production`, `primary.brand`, `primary.production`, `brands`, `productions`, `scope.brands`, `scope.productions`, each take's `production`, and `brand` on each `series` and `productions` entry replace their old names. Updating an older export carries its clips and takes over with the new keys.
- **Export Agent Context writes straight into the folder you choose.** `digest.json`, `Transcripts/`, `Visual/`, `Frames/` and the agent's `shot-list.json` sit at the top of that folder, with no `Context/` folder, and the digest's paths and conventions name them that way. A Context folder exported by 0.17 or earlier keeps its `Context/` folder and is updated in place. An Export with media still puts the agent files in `Context/` beside `Media/`.
- A Resolve CSV with the earlier Identity and Project columns carries over into the Brand and Production columns.
- The inspector fits the default window on macOS again. Its rows are evenly spaced, 10 px apart, and the attributes sit a little closer to the tabs, so Clear and Revert no longer need an 8 px scroll at 1800 × 1118.

## 0.17.0 - 2026-12-16

- **Identities have a four-letter code.** Each Identity keeps its readable name and gains a code, such as `OWMO`, for folder names. Shot Manager suggests the code from the name; change it under each Identity in Configuration. Codes are exactly four letters, A to Z, and no two Identities share one.
- **New Series field, and Identity → Series → Project are linked.** The inspector's first row is now Identity (with its code), Series and Project. Series is optional. Picking a Project fills in its Identity and Series, picking a Series fills in its Identity, and the Series and Project lists show only those of the chosen Identity. A new Series or Project is linked to the Identity and Series of the shots it is first used on. Configuration lists Series beside Identity and Project and lets you change each one's parent.
- Existing Projects are linked to the Identity their shots share. A Project whose shots name more than one Identity is left unlinked and marked **Mixed Identities** in Configuration.
- The inspector's rows now read Sequence, Shot, Take, then Camera, Role, Rank.
- **Export asks who the export is for.** The Export and Export Agent Context dialogs show the primary Identity, Series and Project, pre-filled from the Project with the most selected footage. Change any of them to borrow footage from elsewhere. An Identity is required once any exists.
- **The digest names the Identity, Series and Project.** `primary` gives the chosen Identity with its code, and Series and Project with their slugs. `identities`, `series` and `projects` list every one the clips use, with codes, slugs and parents, and each clip's attributes gain `series`. Only Identity is guaranteed; Series and Project may be null. The digest warns when an Identity has no code or a clip has no Identity. The schema version stays 2: older readers ignore the new fields. Export again to add them.

## 0.16.1 - 2026-12-16

- **Export Agent Context says why it refuses a folder.** "This folder holds an Export with media" now names what it found: a `Media/` folder, `Media/Metadata/resolve-import.csv`, a `Context/digest.json` from an Export with media, or a digest from 0.8 or earlier, which counts as one. Re-exporting into an earlier Agent Context folder still updates it in place.
- **The refused folder stays on screen.** When Export Agent Context or Export refuses a folder, the dialog still shows its path and offers **Change Destination**. The refusal no longer adds "This operation may already have completed; its outcome is unknown", since reviewing a folder writes nothing.
- **The Export Agent Context dialog says less.** Its explanation is now one line: no media, and choose an empty folder or an earlier Agent Context folder to update.

## 0.16.0 - 2026-12-16

- **Sentences no longer hold seconds of silence at their edges.** WhisperX sometimes stretches a word over the pause beside it, so a 6 s "Okay." or a sentence that started 7 s early on "Hey". A sentence's or subtitle's first and last word now counts for at most 600 ms plus 70 ms per letter, which is above the 99th percentile for real words of that length. On the 73-clip Library, 60 of 1,312 digest sentences got tighter edges and none changed otherwise. Words inside a sentence and the `Context/Transcripts/` files are unchanged. Export again to update; no rebuild is needed.
- **Analysis tags skip talk about the recording itself.** Starting or stopping a camera ("okay, A camera started"), camera letters, takes, slates and "filming B-roll" no longer become tags such as `broll`, and the presenter's own clothing and hair count as incidental. Dialogue and frames from the first and last 5 seconds of a shot (15% of very short shots), where cameras start and stop, count less than the middle. Hyphenated words with a one-letter part stay whole, so "T-shirt" becomes `tshirt` instead of `t` and `shirt`. Rebuild **Analysis** to retag existing shots; tags chosen by 0.15.0 or earlier stay valid until then.
- The digest's conventions say tags are search terms, mostly suggested by analysis, not the shooter's intent or a clip's role, and explain the sentence-edge limit.
- **Worker setup shows its progress.** `setup-resources.py worker` numbers each resource (`[1/4] whisperx` and so on), announces each WhisperX step with rough download sizes, and shows uv's and each model file's download progress followed by a "Verifying" line, instead of printing nothing for minutes during the WhisperX install.
- Worker setup's model cleanup no longer skips on Ollama 0.40 and later, whose `manifests-v2` entries link to blobs in the same store, so the retired whisper.cpp model is removed as intended. A link that leaves the store still stops cleanup.

## 0.15.0 - 2026-12-15

- **Dialogue is transcribed with WhisperX, so every word has a real start and end.** whisper.cpp gave each word a single time, about 140 ms late on average, with no end. WhisperX runs Whisper small.en and then aligns each word to the audio. On five Library clips, 79% of word starts landed within 100 ms of the audio (35% before), and transcript accuracy stayed about the same. New transcripts list each word's `startMs`, `endMs` and alignment score in `Context/Transcripts/`. The inspector's word confidence is now that alignment score.
- **Digest sentences end on their last word.** For WhisperX clips, `dialogue` sentence ends and end timecodes come from the last word's aligned end instead of a 400 ms subtitle tail, so the gap to the next sentence is the actual pause. Subtitles keep the tail for readability.
- **Worker setup installs WhisperX into its own folder.** `setup-resources.py worker` puts a pinned Python 3.12, hash-pinned packages and checksummed models into `Resources/WhisperX/` (about 1.8 GB), and the Worker always runs WhisperX from there, never from the Mac's own Python. Homebrew now needs `brew install ffmpeg uv ollama`; whisper.cpp is no longer used, and a full setup removes its old model. Run Worker setup again after updating.
- Clips transcribed by 0.14.0 or earlier keep their whisper.cpp transcripts and still export. Rebuild their **Analysis** to get WhisperX word timing.

## 0.14.0 - 2026-12-14

- **Each frame gets a shot type instead of free-text framing and angle.** Analysis now labels every sampled frame as one of eight types, judged from the picture alone: **talking** (speaking to camera, looking into the lens, selfies included), **action** (doing something, not addressing camera), **person** (in the scene, looking away, not clearly doing a task), **overhead** (straight down at a surface), **pov** (what the person sees, hands in frame from the bottom), **detail** (no person: an object, animal or the space), **screen** (a monitor, phone or display fills the frame) and **unusable** (blurry, mid-whip, lens covered or badly exposed). The vision prompt gives each type a one-line cue. Shot size (close, medium, wide) is no longer asked for, because the model answered "medium" for most frames.
- **Visual spans carry `shotType`.** `Context/Visual/<fingerprint>.json` files are now `schemaVersion` 2, with `shotType` in place of `framing` and `angle`. A new span starts whenever the shot type changes, and consecutive unusable frames merge into one span. The digest's conventions list the eight types and their cues. Shots analysed by 0.13.0 or earlier still export, with a `null` shot type; rebuild their **Analysis** to label them.

## 0.13.0 - 2026-12-14

- **The digest is a short first read again.** Visual descriptions move out of `Context/digest.json` into one `Context/Visual/<fingerprint>.json` per clip, which each clip names in `paths.visual`. On a 73-clip export this takes the digest from about 400k tokens to about 90k, while it still holds every take, all dialogue and the conventions. The reading order tells the agent to open a clip's visual file only when choosing between shots. The digest's `schemaVersion` is now 2. Exporting into a folder written by 0.12.0 or earlier moves its existing spans into the new files, so nothing needs re-exporting.
- **Handheld clips no longer repeat themselves.** Consecutive samples that describe the same view with the same shot size and angle merge into one span covering the whole time, so 20 one-second descriptions of the same guitars on a wall become one. A change of shot size or angle, or a different subject, still starts a new span. Fewer frame images are exported as a result.

## 0.12.0 - 2026-12-14

- **Analysis no longer runs a sound classifier.** It only suggested tags, often wrong ones like "gunshot", and the agent context never used it. Workers no longer need `libtensorflow`, and a full Worker setup removes the old YAMNet model files. Existing analyses stay valid and need no rebuild.
- **Analysis tags skip filler words.** Multi-word suggestions such as "doors and drawers" become "doors" and "drawers", without "and". Tags already on your shots are unchanged.
- **Rebuild Shot Outputs releases each shot as soon as it's cleared**, instead of holding every selected shot until the whole batch finishes.

## 0.11.1 - 2026-12-13

- **Frame angles no longer call handheld selfie shots over-the-shoulder.** Analysis now uses "over-the-shoulder" only when a foreground head or shoulder is in frame, and describes a handheld vlog view where your arm reaches toward the lens as a handheld selfie. Shots analysed by 0.11.0 or earlier keep their old angles until you rebuild their Analysis.

## 0.11.0 - 2026-12-13

- **Status sits above Device** in the Filter panel, and filters now narrow in the order shown. Choosing a Status limits the Device list to devices with shots in that status, and choosing a Device no longer changes the Status counts above it.
- **Export no longer fails on `EBADF: bad file descriptor, close`.** A file that was already read and checked is no longer treated as failed when closing it reports an error, which macOS can do on a NAS after a reconnect. A failed close after writing an export file still fails, and now names the file.
- **Start Hidden** moves to the menu bar icon, between **Show/Hide Shot Manager** and **Exit**. Choose it to toggle launching with the main window hidden; a checkmark shows when it's on. It saves immediately and is no longer in Configuration.
- **The "Preparing" spinner is easy to see.** While Export, Export Agent Context or Commit gathers a large selection before its dialog opens, a large blue spinner and the step's name now sit in a panel in the middle of the window, instead of a small grey wheel.
- **Five Shot Roles.** The Role drop-down now offers **A — Narrative**, **B — Illustrative**, **C — Cutaway**, **E — Establishing** and **T — Transition**, and cards show the letter. Existing A, B and establishing Roles keep their meaning and need no changes (establishing now shows E instead of EST). The digest adds a `roleLegend` with each role's letter, name and definition, `conventions.roles` tells the agent how to use each one in the edit, and the Resolve CSV's Role column uses the same labels, such as `B — Illustrative`.
- **Failed clips are named in the digest.** When a clip fails to export, the digest lists it under `failed` with its error and adds a warning, so an agent knows it is missing instead of drafting around a silent gap. Exporting it again clears the entry.
- **Sequential clips are no longer fake angles.** Clips that share a Shot and Take but have no Camera are angles only when their recordings overlap. Clips recorded one after another become separate takes, keyed `(2)`, `(3)` in recording order, so each keeps its own dialogue. Clips with a Camera group as before.
- **Source timecode for every sentence and span.** Each dialogue sentence and visual span in the digest gives `startTimecode` and `endTimecode` alongside its milliseconds, so a script can cite timecodes without converting drop-frame itself.
- **Shot List ranges.** `Context/shot-list.json` entries may name a clip with `startMs`/`endMs`, timecodes and a note, and a clip may appear more than once. Select by Shot List still selects by clip.
- **Visual descriptions every 15 seconds at most.** Analysis now samples a view again after 15 seconds even when the picture hasn't changed much, so a locked-off demo or talking head isn't one description for minutes. Existing analyses stay valid.
- `[no speech detected]` markers no longer appear as dialogue in the digest.

## 0.10.1 - 2026-12-13

- **Role is manual.** Analysis no longer suggests a Role, so a clip's Role stays blank until you set it, usually at import. Cards and the drop-down show only a Role someone chose, and the digest drops `roleSource`.
- The **primary audio** toggle beside Camera always shows a speaker with sound waves and fills blue when it's on, instead of swapping icons.
- **Slow quits are reported.** Quitting now times each shutdown step. If a quit takes longer than 3 seconds, or the backend has to be stopped, the next launch lists the steps and their times in Session diagnostics.

## 0.10.0 - 2026-12-12

- **Shot Role** marks each clip as **A – Story** (A-roll), **B – Overlay** (B-roll) or **EST – Setting** (establishing). Set it in the metadata panel, which now reads Take | Camera + 🔊 | Role | Rank, and see it as a chip beside each card's Rank. When no Role is set, analysis suggests A-roll or B-roll from how much of the clip is speech. A suggestion shows dashed, with a ✓ to accept it. The digest gives each clip, take and angle its role, says whether a person set it or Shot Manager suggested it, and tells the agent how to use each role. The Resolve CSV gains a Role column, and older digests and CSVs still merge.
- **Each shot card shows one status:** Failed (red), Working (grey with a pulse and progress bar), Queued (grey with a lock), Changes pending (yellow), Synced (blue, Import only) or none. Selection uses a border in the card's own colour. Commit progress is cyan.
- **Failures are actionable.** A red **!** on the card opens **Retry proxy** or **Retry analysis**, **Show in log** and, for Commit and Export failures, **Dismiss**. Commit failures now show in Import. The Filter panel has a **Status** drop-down, and shot names in Session diagnostics select the shot. Informational metadata warnings go to Diagnostics only, and a clip with no video stream or unreadable metadata counts as Failed.
- **Advanced → Export Agent Context** opens the Export dialog for the selected Library shots and writes only the agent context: the digest, transcripts and frames, without source or proxy media. The dialog says so, and its folder stays separate from an Export with media. The **Export Context only** checkbox is gone from the Export dialog, so **Export** always exports media and context together.
- **Advanced → Select by Shot List** replaces the **Import Shot List** button in Library. It selects the shots a Shot List names, such as the agent's `Context/shot-list.json`, and imports or writes nothing. The digest's Shot List convention now uses the new name.

## 0.9.0 - 2026-12-12

- **Export** writes an agent digest. `Context/` holds `digest.json`, transcripts and frame images for each take, with duplicate dialogue across takes removed. `Media/` holds what an editor needs: sources, `Proxy/`, `Subtitles/` and `Metadata/resolve-import.csv`, whose columns use Shot Manager's field labels. Removing a clip's original drops it from the next Export, along with its transcript, proxy, subtitles and frames.
- **Export Context only**, under **Advanced** in the Export dialog, writes the digest, transcripts and frames to a folder of its own without copying source or proxy media, so an agent can start a script draft right away. Its digest is marked `"contents": "context"`, with null media paths and a pointer to the Shot List format.
- **Import Shot List** in Library selects the shots named in a Shot List, such as the `Context/shot-list.json` an agent writes, so the next Export copies media for only the shots the script uses. It reports any fingerprints it couldn't match.
- Audio files import as **W – Audio** clips with their own details, and Comica VM40 recordings are recognised by device. Audio-only clips skip visual analysis.
- The inspector's **Data** tab groups file details into Summary, Transcript (with clickable timestamps), Record and Embedded. Thumbnails show Sequence, Shot, Take and Camera, and lock labels name the work that holds a shot.
- **Delete**, **Rebuild Shot Outputs** and **Clean Orphaned** run in the background with logged progress, and their dialogs open faster. Rebuild checks each shot as it goes, leaves busy shots out instead of refusing the whole selection, and keeps each shot locked until its preview is ready again.
- Library refresh and Workers ride out brief SMB stalls: slow reads, a mount check that hangs, files caught while another Mac replaces them, and a checkpoint that's still listed after Rebuild cleared it. Each is retried quietly and reported only if it persists. Routine dialogue timing merges no longer mark a shot "complete with warnings".

## 0.8.0 - 2026-12-10

- The multi-shot inspector keeps the selected filenames in a scrollable list. Editable drop-downs show **Mixed** when values differ; expand one to see how many selected shots use each option.
- The preview player can switch between the original and a proxy without changing controls or the viewing LUT. **Proxy** is off by default. Shot Manager checks for FFmpeg and optional viewing LUTs at startup and hides controls that aren’t available.
- Library cards now dim when shots aren’t ready to export, instead of showing a separate readiness dot. Proxy and Analysis still show progress. Locked shots are grayscale with a centered lock so you can distinguish them from shots that are still editable.
- If Proxy or Analysis fails, select the affected shots and use **Retry failed processing** beside **Stop** in the inspector. It retries only failed work and disappears once the jobs are requeued.

## 0.7.0 - 2026-12-09

- Workers analyze each shot’s proxy for dialogue, sounds and visual details. Exports include timestamped Insights with framing and angle, subtitles for spoken dialogue, and metadata for editing. Analysis adds search tags without replacing your own.
- Library metadata now includes Sequence, Shot, Take, standardized Camera roles and a clip-specific Rank. Notes are direction for the editor rather than search terms. Import and Library show the same embedded source metadata, including audio streams.
- Media Readiness tracks Proxy and Analysis. Failed jobs can be retried without rebuilding successful shots; **Rebuild Shot Outputs** lets you regenerate Proxy or Analysis separately.
- The app includes the Worker model setup script. Enabling Worker Mode checks the required tools and models and shows installation commands if anything is missing.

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
