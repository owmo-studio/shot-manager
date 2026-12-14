# Reading shot types in visual spans

For the editing workflow in [#12](https://github.com/owmo-studio/shot-manager/issues/12), use Scene and Tags to shortlist clips. To choose moments within a clip, read the `spans` in its `Context/Visual/<fingerprint>.json`, the file the digest names in the clip’s `paths.visual`. Export builds each span from one observation in the clip’s Library Insights, merging consecutive observations that describe the same view with the same shot type:

| Field | What it tells the editor |
| --- | --- |
| `frameMs` | The representative frame to inspect, in milliseconds from the first playable picture. |
| `startMs`, `endMs` | From the start of the visually stable run this frame represents to the next description or the clip end. A long span means the view held, either because the picture did not change noticeably or because later samples described the same view. These are not edit points. |
| `startTimecode`, `endTimecode` | The same times as source timecode, or `null` when the clip’s start timecode is unknown. |
| `description` | The subjects, setting and visible action. |
| `shotType` | One of the eight types below, or `null` for clips analysed before shot types. |
| `frame` | The exported image of the representative frame in `Context/Frames/`, or `null` when it was not exported. |

## Shot types

The vision model picks one type per sampled frame from the picture alone, never from the camera model or other metadata. Each type comes with a one-line visual cue in the prompt, because a bare list of words made the model settle on one answer.

| `shotType` | Visual cue |
| --- | --- |
| `talking` | Someone speaking to camera, looking into the lens, any framing (includes selfies). |
| `action` | A person actively doing something, not addressing camera. |
| `person` | A person in the scene looking away from camera, not clearly doing a task, any angle. |
| `overhead` | Camera looks straight down at a surface. |
| `pov` | What the person sees, their hands in frame from the bottom. |
| `detail` | No person; an object, animal or the space (animals count as detail). |
| `screen` | A monitor, phone or display fills the frame. |
| `unusable` | Blurry, mid-whip, lens covered or badly exposed. |

Shot size (close, medium, wide) is not labelled: in testing the model leaned heavily toward “medium” whatever the frame showed.

Example:

```json
{
  "startMs": 14481,
  "endMs": 16983,
  "frameMs": 14982,
  "description": "A person's hands are unwrapping a plastic bag to reveal a spool of 3D printing filament on a wooden table.",
  "shotType": "overhead",
  "frame": "Context/Frames/<fingerprint>/000014982.jpg"
}
```

This is a candidate detail insert; open its frame image, or seek the exported proxy at 14.982 seconds, to judge the cut. Treat the shot type as a hint, not a verified camera position. In testing on 132 Library frames it matched a hand-labelled answer about 70% of the time.

Shot types stay on the individual observations, never become clip attributes, and are not inputs to tag selection. Motion is not analyzed. Clips analysed by 0.13.0 or earlier have free-text `framing` and `angle` in their Insights instead, and export with a `null` shot type until you rebuild their **Analysis**.
