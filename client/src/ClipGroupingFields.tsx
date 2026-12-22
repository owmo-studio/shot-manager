import { createPortal } from 'react-dom';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { VideoShot } from '../../shared/shots';
import { cameraLabels, GROUPING_MAX_LENGTH, keyAudioLabels, type KeyAudio, normalizeGroupingText, rankLabels, roleLabels, roleName, validateOrganizationAction, type OrganizationAction } from '../../shared/organization';
import { AttributeLabel } from './AttributeLabel';
import { TakeIssuesContext } from './ClipViewContext';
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
    // A Take that looks wrong turns its label red. Session diagnostics gives the reason.
    const issues = useContext(TakeIssuesContext);
    const warned = field === 'take' && shots.some(clip => issues.has(clip.id));
    function edit(next: string) {
        setValue(next);
        try { submit(validateOrganizationAction({field, operation:'set', value:next})); }
        catch (error) { onInvalid((error as Error).message); }
    }
    return <div data-attribute-field={field} data-library-diff={changed} className={'min-w-0 text-xs text-zinc-400' + (changed ? ' rounded-md bg-amber-400/5 ring-1 ring-amber-400/50' : '')}>
        <AttributeLabel className={warned ? 'text-red-400' : ''} title={warned ? 'This Take may be wrong. Session diagnostics says why.' : undefined} onClear={() => edit('')}>{label}</AttributeLabel>
        {choices ? <div className={children ? 'flex' : undefined}><select aria-label={label} value={value}
            className={inputStyle + (children ? ' rounded-r-none' : '')} onChange={e => edit(e.target.value)}>
            <option value="">{optionLabel('', field === 'rank' ? 'Unranked' : 'Unassigned')}</option>
            {mixed && <option disabled value="mixed">Mixed</option>}
            {Object.entries(choices).map(([key, title]) => <option key={key} value={key}>{optionLabel(key, field === 'camera' ? key + ' — ' + title : title)}</option>)}
        </select>{children}</div> : <input ref={input} type="text" aria-label={label} aria-invalid={warned || undefined} inputMode={field === 'take' ? 'numeric' : 'text'} autoComplete="off"
            className={inputStyle} maxLength={GROUPING_MAX_LENGTH} placeholder={mixed ? 'Mixed' : ''} value={value}
            onChange={e => edit(e.target.value)} onBlur={() => {
                if (!failure) setValue(field === 'take' && value ? String(Number(value)) : normalizeGroupingText(value));
                flush();
            }} />}
    </div>;
}
// Key audio: whether the agent digest uses this clip's audio for its take's dialogue or listens to it as music.
// A compact drop-down joined to the right edge of the Camera drop-down; blue with the chosen icon when set, a dash when the selection is mixed.
const keyAudioChoices: { value: KeyAudio | ''; label: string }[] = [
    { value: '', label: 'Not key audio' }, ...Object.entries(keyAudioLabels).map(([value, label]) => ({ value: value as KeyAudio, label })),
];
function KeyAudioIcon({ kind }: { kind: KeyAudio | '' | 'mixed' }) {
    const svg = 'h-3.5 w-3.5 fill-none stroke-current';
    if (kind === 'dialogue') return <svg aria-hidden="true" viewBox="0 0 16 16" className={svg} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="5.5" cy="5" r="2.5" /><path d="M1.5 13.5c0-2.5 1.8-4 4-4s4 1.5 4 4" /><path d="M11.5 3.5a3 3 0 0 1 0 4" /><path d="M13.25 2a5.25 5.25 0 0 1 0 7" />
    </svg>;
    if (kind === 'music') return <svg aria-hidden="true" viewBox="0 0 16 16" className={svg} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6 12V3.5l7-1.5v8.5" /><circle cx="4.25" cy="12" r="1.75" /><circle cx="11.25" cy="10.5" r="1.75" />
    </svg>;
    if (kind === 'mixed') return <svg aria-hidden="true" viewBox="0 0 16 16" className={svg} strokeWidth="1.5" strokeLinecap="round"><path d="M4 8h8" /></svg>;
    return <svg aria-hidden="true" viewBox="0 0 16 16" className={svg + ' opacity-60'} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z" /><path d="M11 5.5a3.5 3.5 0 0 1 0 5" />
    </svg>;
}
function KeyAudioDropdown({ shots, submit, onInvalid }: Props) {
    const [open, setOpen] = useState<DOMRect | null>(null);
    const root = useRef<HTMLDivElement>(null);
    const menu = useRef<HTMLUListElement>(null);
    useEffect(() => {
        if (!open) return;
        const close = (event: MouseEvent) => { if (!root.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) setOpen(null); };
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(null); };
        document.addEventListener('mousedown', close); document.addEventListener('keydown', escape);
        return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', escape); };
    }, [open]);
    useEffect(() => { setOpen(null); }, [shots.map(clip => clip.id).join()]);
    const values = shots.map(clip => clip.organization?.keyAudio ?? '');
    const mixed = values.some(value => value !== values[0]);
    const current: KeyAudio | '' | 'mixed' = mixed ? 'mixed' : values[0] ?? '';
    const on = current === 'dialogue' || current === 'music';
    const changed = libraryAttributeChanged(shots, 'keyAudio');
    function choose(value: KeyAudio | '') {
        setOpen(null);
        try { submit(validateOrganizationAction({ field: 'keyAudio', operation: 'set', value })); }
        catch (error) { onInvalid((error as Error).message); }
    }
    const count = (value: KeyAudio | '') => mixed ? values.filter(item => item === value).length : 0;
    const title = 'Key audio: the agent digest derives context from every key clip in a take. Dialogue is transcribed for the script; Music is listened to for timing and what is being played.';
    return <div ref={root} data-attribute-field="keyAudio" data-library-diff={changed} className="relative mt-1.5 flex shrink-0">
        <button type="button" aria-label="Key audio" aria-haspopup="listbox" aria-expanded={!!open} data-key-audio={current} title={title}
            onClick={event => setOpen(open ? null : event.currentTarget.getBoundingClientRect())}
            className={'flex h-9 items-center rounded-r-lg border border-l-0 px-2 outline-none focus-visible:ring-1 focus-visible:ring-blue-400/60 ' +
                (on ? 'border-blue-400 bg-blue-500 text-white shadow-inner hover:bg-blue-400' : mixed ? 'border-blue-400/60 bg-blue-500/30 text-blue-100' : 'border-white/10 bg-black/10 text-zinc-500 hover:bg-white/5 hover:text-zinc-300') +
                (changed ? ' ring-1 ring-amber-400/50' : '')}>
            <KeyAudioIcon kind={current} />
        </button>
        {open && createPortal(<ul ref={menu} role="listbox" aria-label="Key audio choices" style={{ position: 'fixed', top: open.bottom + 4, left: open.right - 144 }}
            className="z-50 w-36 overflow-hidden rounded-lg border border-white/10 bg-zinc-900 py-1 text-xs text-zinc-200 shadow-xl">
            {keyAudioChoices.map(choice => <li key={choice.value} role="option" aria-selected={current === choice.value}>
                <button type="button" aria-label={'Key audio: ' + choice.label} onClick={() => choose(choice.value)}
                    className={'flex w-full cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left hover:bg-white/10' + (current === choice.value ? ' text-blue-300' : '')}>
                    <KeyAudioIcon kind={choice.value} />{choice.label}{count(choice.value) ? ` (${count(choice.value)})` : ''}
                </button>
            </li>)}
        </ul>, document.body)}
    </div>;
}
export function ClipGroupingFields(props: Props) {
    return <div className="grid gap-2.5" data-clip-grouping>
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_3.25rem] gap-2">
            <FieldInput {...props} field="sequence" /><FieldInput {...props} field="shot" /><FieldInput {...props} field="take" />
        </div>
        <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,0.9fr)] gap-2">
            <FieldInput {...props} field="role" />
            <FieldInput {...props} field="camera"><KeyAudioDropdown {...props} /></FieldInput><FieldInput {...props} field="rank" />
        </div>
    </div>;
}
