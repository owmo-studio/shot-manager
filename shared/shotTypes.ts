// The kind of shot a sampled frame shows, judged from the picture alone. Each type has a
// one-line visual cue: bare lists of words make the vision model settle on one answer.
export const shotTypes = ['talking', 'action', 'person', 'overhead', 'pov', 'detail', 'screen', 'unusable'] as const;
export type ShotType = typeof shotTypes[number];

export const shotTypeCues: Record<ShotType, string> = {
    talking: 'someone speaking to camera, looking into the lens, any framing (includes selfies)',
    action: 'a person actively doing something, not addressing camera',
    person: 'a person in the scene looking away from camera, not clearly doing a task, any angle',
    overhead: 'camera looks straight down at a surface',
    pov: 'what the person sees, their hands in frame from the bottom',
    detail: 'no person; an object, animal or the space (animals count as detail)',
    screen: 'a monitor, phone or display fills the frame',
    unusable: 'blurry, mid-whip, lens covered or badly exposed',
};

export const isShotType = (value: unknown): value is ShotType => (shotTypes as readonly unknown[]).includes(value);
