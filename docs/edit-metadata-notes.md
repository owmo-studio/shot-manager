# Edit metadata discussion

All editor-entered fields remain optional. The editor generally expects to fill them in at Import, but a missing value is not a blocker.

**Brand (agreed; called Identity before 0.18):** Who the footage was made for. An editing agent should stay within the selected Brand unless the editor explicitly includes a shot from another Brand. That exception applies to the shot, not its whole Brand.

**Production (agreed; called Project before 0.18):** The one video the footage is shot for. It was first a Project, the real-world project a shot relates to (such as building an XY pad), with the Production defined later at edit handoff. In practice each video is the unit of work, so the field names the Production directly.

**Scene (agreed):** A short, editor-written answer to “What is this shot about?” For multi-camera coverage, the editor can describe just one shot, preferably the A camera, and leave Scene blank on the other angles. Do not require duplicate entry or copy Scene between Library records.

**Sequence (agreed):** A collection of related shots, named by the editor. The relationship can be a shoot day, location, activity, or filming intent. This is a footage grouping, not a prescribed timeline order.

**Shot (agreed):** The field is named **Shot**; its value is an editor-assigned code such as HELLO. Ideally the code identifies one intended shot within its Production and Sequence. Reuse it across takes and camera angles of that shot; it does not have to be unique across the Library.

**Take (agreed):** The numerical attempt at a given Shot. Multiple cameras recording the same attempt share its Take.

**Camera (agreed design):** An optional editorial role within one Shot and Take, not the physical device or a permanent camera assignment. Use a single-select dropdown with a blank option and five supported values:

| Value | Editing intent |
| --- | --- |
| A — Hero | The primary view for most of the edit: presenter, main action, or overhead, as appropriate. |
| B — Secondary | A supporting angle for hiding cuts, adding interest, or showing a detail such as hands playing keys or assembling hardware, including in a multi-view layout. |
| C — Tertiary | An additional perspective to use sparingly, generally less often than B. |
| S — Screen | Screen or game capture: footage recorded straight from a display, such as a desktop recording or gameplay, rather than shot with a camera. Signals a screen-led layout: typically S is the main picture, A is the presenter inset, and B may provide another inset. This is a layout cue, not a fourth-priority angle. |
| W — Audio | Separately recorded audio for the take, such as a safety recording of dialogue or a music mix. It has no picture and is synced in Resolve by waveform. Notes say how to use it; set its Key audio to Dialogue to make it the take's dialogue source, or to Music to have the agent listen to it for timing. |

Count distinct nonblank Camera values among clips for the same Shot and Take within their Production and Sequence. Zero or one distinct value is single-camera coverage; two or more indicate multi-camera coverage. W adds sound, not a view, so it does not count toward picture coverage. Repeated clips with the same value do not create another angle. A lone S still identifies screen footage; do not assume an inset exists.

**Related angles at export (open):** Within the relevant Production and Sequence, Shot identifies the intended shot, Take distinguishes attempts, and Camera distinguishes views of an attempt. The edit handoff may need to identify those relationships and which shot carries the editor’s Scene without copying that annotation onto each Library record. A camera letter alone, or matching blank fields, is not evidence of a relationship. The export representation is not decided.

**Rank (agreed):** A preference for an individual clip. Keep the existing thumbnail tiers: **Preferred** (yellow ★), **Approved** (blue ✓), **Fallback** (red ▼), and **Unranked** (no icon, no preference recorded). The editor may rank several selected clips together, but Rank never propagates to another camera or take. It guides the edit without imposing cut quotas, exclusions, or an export gate. For example, the agent can use a Preferred A recording for dialogue and cut to a sharp moment on a Fallback B recording when that view serves the edit.

**Notes (agreed):** Free-form direction from the person reviewing a clip to its human or machine editor. Exclude Notes from shot search in both Import and Library; preserve the committed text in the export (digest `attributes.notes` and Resolve `Comments`). For example, “Skip the part where I read the manual and focus on the unboxing” guides the cut; the word “manual” in that direction should not by itself make this clip a search result.

**Tags (agreed; no behavior change):** Keywords for finding shots. Keep manual and analysis-generated tags, search, and export as they are. The editing agent uses tags to shortlist clips and timestamped dialogue, sound, and visual observations to choose moments. Tags are not cut points, and an absent tag does not rule out a useful moment.

**Filter handoff (open):** Consider letting the editor hand a Library filter to an editing agent as a way of saying “these are the shots I have in mind.” The handoff format and selection rules are not decided.
