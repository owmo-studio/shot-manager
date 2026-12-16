import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { VideoShot } from '../../shared/shots';
import { cameraLabels, GROUPING_MAX_LENGTH, normalizeGroupingText, rankLabels, roleLabels, roleName, validateOrganizationAction, type OrganizationAction } from '../../shared/organization';
import { AttributeLabel } from './AttributeLabel';
import { libraryAttributeChanged } from './libraryDiff';

const inputStyle = 'mt-1.5 block h-9 w-full min-w-0 rounded-lg border border-white/10 bg-black/10 px-3 text-xs text-zinc-200 outline-none focus:border-blue-400/50 placeholder:text-zinc-600';
type Field = 'sequence' | 'shot' | 'take' | 'camera' | 'rank' | 'role';
const roleChoices = Object.fromEntries(Object.keys(roleLabels).map(key => [key, roleName(key as keyof typeof roleLabels)]));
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
        {choices ? <div className={children ? 'flex' : undefined}><select aria-label={label} value={value}
            className={inputStyle + (children ? ' rounded-r-none' : '')} onChange={e => edit(e.target.value)}>
            <option value="">{optionLabel('', field === 'rank' ? 'Unranked' : 'Unassigned')}</option>
            {mixed && <option disabled value="mixed">Mixed</option>}
            {Object.entries(choices).map(([key, title]) => <option key={key} value={key}>{optionLabel(key, field === 'camera' ? key + ' — ' + title : title)}</option>)}
        </select>{children}</div> : <input ref={input} type="text" aria-label={label} inputMode={field === 'take' ? 'numeric' : 'text'} autoComplete="off"
            className={inputStyle} maxLength={GROUPING_MAX_LENGTH} placeholder={mixed ? 'Mixed' : ''} value={value}
            onChange={e => edit(e.target.value)} onBlur={() => {
                if (!failure) setValue(field === 'take' && value ? String(Number(value)) : normalizeGroupingText(value));
                flush();
            }} />}
    </div>;
}
// Always a speaker with sound; a filled blue button when on, half-filled when the selection is mixed.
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
        className={'mt-1.5 flex h-9 shrink-0 cursor-pointer items-center rounded-r-lg border border-l-0 px-2 focus-within:ring-1 focus-within:ring-blue-400/60 ' +
            (on ? 'border-blue-400 bg-blue-500 text-white shadow-inner hover:bg-blue-400' : mixed ? 'border-blue-400/60 bg-blue-500/30 text-blue-100' : 'border-white/10 bg-black/10 text-zinc-500 hover:bg-white/5 hover:text-zinc-300') +
            (changed ? ' ring-1 ring-amber-400/50' : '')}>
        <input ref={box} type="checkbox" aria-label="Primary audio" className="sr-only"
            checked={on} onChange={event => {
                try { submit(validateOrganizationAction({ field: 'primaryAudio', operation: 'set', value: event.currentTarget.checked ? 'true' : '' })); }
                catch (error) { onInvalid((error as Error).message); }
            }} />
        <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 fill-none stroke-current" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z" /><path d="M11 5.5a3.5 3.5 0 0 1 0 5" /><path d="M12.75 3.5a6 6 0 0 1 0 9" />
        </svg>
    </label>;
}
export function ClipGroupingFields(props: Props) {
    return <div className="grid gap-2.5" data-clip-grouping>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_3.25rem] gap-2">
            <FieldInput {...props} field="sequence" /><FieldInput {...props} field="shot" /><FieldInput {...props} field="take" />
        </div>
        <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1.1fr)_minmax(0,0.9fr)] gap-2">
            <FieldInput {...props} field="camera"><PrimaryAudioToggle {...props} /></FieldInput>
            <FieldInput {...props} field="role" /><FieldInput {...props} field="rank" />
        </div>
    </div>;
}
