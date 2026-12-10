import { useEffect, useRef, useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import { cameraLabels, GROUPING_MAX_LENGTH, normalizeGroupingText, rankLabels, validateOrganizationAction, type OrganizationAction } from '../../shared/organization';
import { AttributeLabel } from './AttributeLabel';
import { libraryAttributeChanged } from './libraryDiff';

const inputStyle = 'mt-1.5 block h-9 w-full min-w-0 rounded-lg border border-white/10 bg-black/10 px-3 text-xs text-zinc-200 outline-none focus:border-blue-400/50 placeholder:text-zinc-600';
type Field = 'sequence' | 'shot' | 'take' | 'camera' | 'rank';
interface Props {
    shots: VideoShot[]; pending: number; failure: string | null;
    submit: (action: OrganizationAction) => void; onInvalid: (message: string) => void; flush: () => void;
}
function FieldInput({ field, shots, pending, failure, submit, onInvalid, flush }: Props & {field: Field}) {
    const label = field[0].toUpperCase() + field.slice(1);
    const values = shots.map(clip => String(clip.organization?.[field] ?? ''));
    const mixed = values.some(value => value !== values[0]);
    const choices = field === 'camera' ? cameraLabels : field === 'rank' ? rankLabels : undefined;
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
        {choices ? <select aria-label={label} value={value} className={inputStyle} onChange={e => edit(e.target.value)}>
            <option value="">{optionLabel('', field === 'rank' ? 'Unranked' : 'Unassigned')}</option>
            {mixed && <option disabled value="mixed">Mixed</option>}
            {Object.entries(choices).map(([key, title]) => <option key={key} value={key}>{optionLabel(key, field === 'camera' ? key + ' — ' + title : title)}</option>)}
        </select> : <input ref={input} type="text" aria-label={label} inputMode={field === 'take' ? 'numeric' : 'text'} autoComplete="off"
            className={inputStyle} maxLength={GROUPING_MAX_LENGTH} placeholder={mixed ? 'Mixed' : ''} value={value}
            onChange={e => edit(e.target.value)} onBlur={() => {
                if (!failure) setValue(field === 'take' && value ? String(Number(value)) : normalizeGroupingText(value));
                flush();
            }} />}
    </div>;
}
export function ClipGroupingFields(props: Props) {
    return <div className="grid gap-4" data-clip-grouping>
        <div className="grid grid-cols-2 gap-3">
            <FieldInput {...props} field="sequence" /><FieldInput {...props} field="shot" />
        </div>
        <div className="grid grid-cols-[minmax(0,0.7fr)_minmax(0,1.4fr)_minmax(0,1fr)] gap-2">
            <FieldInput {...props} field="take" /><FieldInput {...props} field="camera" /><FieldInput {...props} field="rank" />
        </div>
    </div>;
}
