export function ConfirmationOption({ label, detail, action, checked, disabled, onChange }: {
    label: string;
    detail: string;
    action: string;
    checked: boolean;
    disabled: boolean;
    onChange: (checked: boolean) => void;
}) {
    return <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-white/10 p-3 text-sm hover:bg-white/5">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.currentTarget.checked)}
            aria-label={action} className="mt-0.5 accent-blue-500" />
        <span><span className="block text-zinc-200">{label}</span><span className="block text-xs text-zinc-500">{detail}</span></span>
    </label>;
}
