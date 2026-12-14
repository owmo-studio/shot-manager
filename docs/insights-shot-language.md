# Reading framing and angle in Insights

For the editing workflow in [#12](https://github.com/owmo-studio/shot-manager/issues/12), use Scene and Tags to shortlist clips. To choose moments within a clip, read the `spans` in its `Context/Visual/<fingerprint>.json`, the file the digest names in the clip’s `paths.visual`. Export builds each span from one observation in the clip’s Library Insights, merging consecutive observations that describe the same view with the same shot size and angle:

| Field | What it tells the editor |
| --- | --- |
| `frameMs` | The representative frame to inspect, in milliseconds from the first playable picture. |
| `startMs`, `endMs` | From the start of the visually stable run this frame represents to the next description or the clip end. A long span means the view held, either because the picture did not change noticeably or because later samples described the same view. These are not edit points. |
| `startTimecode`, `endTimecode` | The same times as source timecode, or `null` when the clip’s start timecode is unknown. |
| `description` | The subjects, setting and visible action. |
| `framing` | A short free-text description of how tight or wide the view is **and what it frames**. |
| `angle` | A short free-text description of the viewpoint. |
| `frame` | The exported image of the representative frame in `Context/Frames/`, or `null` when it was not exported. |

Example from the isolated trial, without correcting the model’s wording:

```json
{
  "startMs": 14481,
  "endMs": 16983,
  "frameMs": 14982,
  "description": "A person's hands are unwrapping a plastic bag to reveal a spool of 3D printing filament on a wooden table.",
  "framing": "Close-up shot focusing on the hands and the spool.",
  "angle": "Overhead view looking down at the hands and table.",
  "frame": "Context/Frames/<fingerprint>/000014982.jpg"
}
```

This is a candidate detail insert; open its frame image, or seek the exported proxy at 14.982 seconds, to judge the cut. The model sometimes calls an oblique downward view “overhead.” Treat terminology as a hint, not a verified camera position.

There is no required vocabulary. Either descriptor can be `null` when unclear or inapplicable (for example, a screen capture has no physical camera angle). Older completed Insights can omit both fields. Rebuild **Analysis** only if you want them on an existing clip. Motion is not analyzed. Framing and angle stay on the individual observations, never become clip attributes, and are not inputs to tag selection.

### Film terms you may encounter

These are examples to help interpret the prose, not categories the model must choose or codes the app stores.

| Framing term | Usual meaning |
| --- | --- |
| Extreme wide / extreme long (EWS / ELS) | The setting dominates; an individual subject is tiny. |
| Wide / long (WS / LS) | Shows the subject in its surroundings. |
| Full (FS) | A head-to-toe person substantially fills the frame. |
| Medium wide (MWS) | Roughly knees or mid-thigh up; includes the cowboy variation. |
| Medium (MS) | Roughly waist up, with room for gestures. |
| Medium close-up (MCU) | Chest or shoulders up. |
| Close-up (CU) | A face, hands or key object fills the view. |
| Extreme close-up (ECU) | One small feature, such as an eye or individual knob, fills the image. |

For viewpoint, *eye level* is roughly level with the subject’s eyes; *high* and *low* look down and up respectively. *Overhead* or *bird’s-eye* means directly above, not merely looking down at a table. A *Dutch* angle has a canted horizon. *Over-the-shoulder* (OTS) looks past a visible foreground shoulder; *point of view* (POV) suggests a participant’s perspective.
