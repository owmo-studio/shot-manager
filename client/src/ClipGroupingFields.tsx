import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { VideoShot } from '../../shared/shots';
import { cameraLabels, GROUPING_MAX_LENGTH, normalizeGroupingText, rankLabels, roleLabels, validateOrganizationAction, type OrganizationAction } from '../../shared/organization';
import { AttributeLabel } from './AttributeLabel';
import { libraryAttributeChanged } from './libraryDiff';

const inputStyle = 'mt-1.5 block h-9 w-full min-w-0 rounded-lg border border-white/10 bg-black/10 px-3 text-xs text-zinc-200 outline-none focus:border-blue-400/50 placeholder:text-zinc-600';
type Field = 'sequence' | 'shot' | 'take' | 'camera' | 'rank' | 'role';
const roleChoices = Object.fromEntries(Object.entries(roleLabels).map(([key, role]) => [key, `${role.letter} — ${role.title}`]));
interface Props {
    shots: VideoShot[]; pending: number; failure: string | null;
    submit: (action: OrganizationAction) => void; onInvalid: (message: string) => void; flush: () => void;
}
function FieldInput({ field, shots, pending, failure, submit, onInvalid, flush, children }: Props & { field: Field; children?: ReactNode }) {
    const label = field[0].toUpperCase() + field.slice(1);
    const values = shots.map(clip => String(clip.organization?.[field] ?? ''));
    const mixed = values.some(value => value !== values[0]);
    const choices = field === 'camera' ? cameraLabels : field === 'rank' ? rankLabels : field === 'role' ? roleChoices : undefined;
    function optionLabel(key: string, title: string) {
        if (!mixed) return title;
        const count = values.filter(value => value === key).length;
        return count ? `${title} (${count})` : title;
    }
    const saved = mixed ? (choices ? 'mixed' : '') : values[0] ?? '';
    // Analysis can suggest a Role for clips that have none, when every selected clip agrees.
    const suggestion = field === 'role' && !mixed && !values[0] && shots.length > 0 && shots.every(clip => clip.suggestedRole === shots[0].suggestedRole)
        ? shots[0].suggestedRole : undefined;
    const [value, setValue] = useState(saved);
    const input = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (!pending && !failure && (!input.current || document.activeElement !== input.current)) setValue(saved);
    }, [pending, failure, saved]);
    const changed = libraryAttributeChanged(shots, field);
    function edit(next: string) {
        setValue(next);
        try { submit(validateOrganizationAction({field, operation:'set', value:next})); }
        catch (error) { onInvalid((error as Error).message); }
    }
    return <div data-attribute-field={field} data-library-diff={changed} className={'min-w-0 text-xs text-zinc-400' + (changed ? ' rounded-md bg-amber-400/5 ring-1 ring-amber-400/50' : '')}>
        <AttributeLabel onClear={() => edit('')}>{label}</AttributeLabel>
        {choices ? <div className={children || suggestion ? 'flex' : undefined}><select aria-label={label} value={value}
            title={suggestion ? `Suggested from analysis: ${roleChoices[suggestion]}. Accept it with ✓, or choose a Role.` : undefined}
            className={inputStyle + (children || suggestion ? ' rounded-r-none' : '') + (suggestion ? ' border-dashed text-zinc-400' : '')} onChange={e => edit(e.target.value)}>
            <option value="">{suggestion ? roleChoices[suggestion] : optionLabel('', field === 'rank' ? 'Unranked' : 'Unassigned')}</option>
            {mixed && <option disabled value="mixed">Mixed</option>}
            {Object.entries(choices).map(([key, title]) => <option key={key} value={key}>{optionLabel(key, field === 'camera' ? key + ' — ' + title : title)}</option>)}
        </select>{children}{suggestion && <button type="button" aria-label={`Accept suggested Role ${roleChoices[suggestion]}`} title={`Accept ${roleChoices[suggestion]}`}
            onClick={() => edit(suggestion)}
            className="mt-1.5 flex h-9 shrink-0 items-center rounded-r-lg border border-l-0 border-dashed border-white/10 bg-black/10 px-2 text-zinc-400 hover:text-zinc-100">
            <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><path d="M3 8.5l3 3 7-7" /></svg>
        </button>}</div> : <input ref={input} type="text" aria-label={label} inputMode={field === 'take' ? 'numeric' : 'text'} autoComplete="off"
            className={inputStyle} maxLength={GROUPING_MAX_LENGTH} placeholder={mixed ? 'Mixed' : ''} value={value}
            onChange={e => edit(e.target.value)} onBlur={() => {
                if (!failure) setValue(field === 'take' && value ? String(Number(value)) : normalizeGroupingText(value));
                flush();
            }} />}
    </div>;
}
// Marks the clip whose dialogue the digest uses for its Take. Joined to the right edge of the Camera drop-down.
function PrimaryAudioToggle({ shots, submit, onInvalid }: Props) {
    const checked = shots.filter(clip => clip.organization?.primaryAudio).length;
    const mixed = checked > 0 && checked < shots.length;
    const box = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => { if (box.current) box.current.indeterminate = mixed; }, [mixed]);
    const changed = libraryAttributeChanged(shots, 'primaryAudio');
    const on = shots.length > 0 && checked === shots.length;
    const title = "Primary audio: use this clip's audio for the Take's dialogue in the agent digest";
    return <label data-attribute-field="primaryAudio" data-library-diff={changed} title={title}
        className={'mt-1.5 flex h-9 shrink-0 cursor-pointer items-center rounded-r-lg border border-l-0 border-white/10 px-2 focus-within:border-blue-400/50 ' +
            (on ? 'bg-blue-500/20 text-blue-200' : mixed ? 'bg-blue-500/10 text-blue-300' : 'bg-black/10 text-zinc-500 hover:text-zinc-300') +
            (changed ? ' ring-1 ring-amber-400/50' : '')}>
        <input ref={box} type="checkbox" aria-label="Primary audio" className="sr-only"
            checked={on} onChange={event => {
                try { submit(validateOrganizationAction({ field: 'primaryAudio', operation: 'set', value: event.currentTarget.checked ? 'true' : '' })); }
                catch (error) { onInvalid((error as Error).message); }
            }} />
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z" />{(on || mixed) && <><path d="M11 5.5a3.5 3.5 0 0 1 0 5" /><path d="M12.75 3.5a6 6 0 0 1 0 9" /></>}
        </svg>
    </label>;
}
export function ClipGroupingFields(props: Props) {
    return <div className="grid gap-4" data-clip-grouping>
        <div className="grid grid-cols-2 gap-3">
            <FieldInput {...props} field="sequence" /><FieldInput {...props} field="shot" />
        </div>
        <div className="grid grid-cols-[3.25rem_minmax(0,1.4fr)_minmax(0,1.1fr)_minmax(0,0.85fr)] gap-2">
            <FieldInput {...props} field="take" />
            <FieldInput {...props} field="camera"><PrimaryAudioToggle {...props} /></FieldInput>
            <FieldInput {...props} field="role" /><FieldInput {...props} field="rank" />
        </div>
    </div>;
}
