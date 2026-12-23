import { useState } from 'react';
import type { VideoShot } from '../../shared/shots';
import { emptyClipFilters, filterOptions, NOT_SET, UNASSIGNED_BRAND } from './clipFilters';
import type { ClipFilters, StatusContext } from './clipFilters';
import { FilterDropdown } from './FilterDropdown';
import { cardStatusLabels } from './cardState';
import type { CardStatus } from './cardState';

const inputStyle = 'w-full min-w-0 rounded-md border border-white/15 bg-[#1b2029] px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-blue-400 placeholder:text-zinc-600';
const queryActionStyle = 'text-xs text-zinc-400 transition enabled:cursor-pointer enabled:hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400 disabled:cursor-default disabled:opacity-40';
export function ClipFilterPanel({ shots, filters, onChange, onReapply, canReapply, statusContext }: {
    shots: VideoShot[]; filters: ClipFilters; onChange: (filters: ClipFilters) => void; onReapply: () => void; canReapply: boolean;
    statusContext?: StatusContext;
}) {
    const [resetRevision, setResetRevision] = useState(0);
    const toggle = (field: 'series' | 'productions' | 'devices' | 'tags' | 'statuses', value: string) => {
        const current: string[] = filters[field];
        onChange({ ...filters, [field]: current.includes(value) ? current.filter(item => item !== value) : [...current, value] });
    };
    function choices(field: 'devices') {
        const options = filterOptions(shots, filters, field, statusContext);
        const noChoice = options.filter(([, count]) => count > 0).length <= 1;
        return <ul aria-label={`${field === 'devices' ? 'Device' : field === 'productions' ? 'Production' : 'Tag'} filters`} className="max-h-52 space-y-0.5 overflow-y-auto">
            {options.map(([value]) => <li key={value}>
                <button type="button" role="checkbox" aria-checked={filters[field].includes(value)}
                    disabled={noChoice && !filters[field].includes(value)}
                    aria-label={`Filter shots by ${field === 'devices' ? 'device' : field === 'productions' ? 'production' : 'tag'}: ${value}`}
                    aria-pressed={filters[field].includes(value)} onClick={() => toggle(field, value)}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs enabled:hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-blue-400 disabled:opacity-40 disabled:cursor-not-allowed">
                    <span aria-hidden="true" className={`grid size-3.5 shrink-0 place-items-center rounded-sm border ${filters[field].includes(value) ? 'border-zinc-400 bg-white/10 text-white' : 'border-zinc-600'}`}>
                        {filters[field].includes(value) && '✓'}
                    </span>
                    <span className="min-w-0 flex-1 truncate" title={value}>{value}</span>
                </button>
            </li>)}
            {!options.length && <li className="px-2 py-1 text-xs text-zinc-500">No matches</li>}
        </ul>;
    }
    const brands = filterOptions(shots, filters, 'brand');
    const availableBrands = brands.filter(([, count]) => count > 0);
    const hasFilters = !!filters.brand || !!filters.series.length || !!filters.productions.length || !!filters.tags.length || !!filters.devices.length || !!filters.statuses.length;
    return <section aria-label="Filters" className="space-y-5">
        <div className="space-y-2">
            <h2 className="text-sm font-medium text-zinc-200">Search</h2>
            <input type="search" aria-label="Search shots" placeholder="Search shots…" className={inputStyle}
                value={filters.search} onChange={event => onChange({ ...filters, search: event.target.value })} />
        </div>
        <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-medium text-zinc-200">Filter By</h2>
            <div className="flex items-center gap-3">
                <button type="button" aria-label="Refresh search and filters" className={queryActionStyle}
                    disabled={!canReapply} onClick={onReapply}>Refresh</button>
                <button type="button" aria-label="Clear filters" className={queryActionStyle} disabled={!hasFilters}
                    onClick={() => { onChange({ ...emptyClipFilters(), search: filters.search }); setResetRevision(value => value + 1); }}>Clear</button>
            </div>
        </div>
        <div className="space-y-2">
            <span className="block text-xs text-zinc-400">Brand</span>
            <select aria-label="Filter by Brand" className={`${inputStyle} disabled:opacity-40 disabled:cursor-not-allowed`} value={filters.brand || (availableBrands.length === 1 ? availableBrands[0][0] : '')}
                disabled={!filters.brand && availableBrands.length <= 1}
                onChange={event => onChange({ ...filters, brand: event.target.value })}>
                <option value="">All</option>
                {brands.map(([value]) => <option key={value} value={value}>{value === UNASSIGNED_BRAND ? 'Unassigned' : value}</option>)}
            </select>
        </div>
        <FilterDropdown key={`series-${resetRevision}`} label="Series" options={filterOptions(shots, filters, 'series')}
            selected={filters.series} onToggle={value => toggle('series', value)} format={value => value === NOT_SET ? 'No Series Set' : value} />
        <FilterDropdown key={`productions-${resetRevision}`} label="Production" options={filterOptions(shots, filters, 'productions')}
            selected={filters.productions} onToggle={value => toggle('productions', value)} format={value => value === NOT_SET ? 'No Production Set' : value} />
        <FilterDropdown key={`tags-${resetRevision}`} label="Tags" options={filterOptions(shots, filters, 'tags')}
            selected={filters.tags} onToggle={value => toggle('tags', value)} />
        {statusContext && <FilterDropdown key={`statuses-${resetRevision}`} label="Status" options={filterOptions(shots, filters, 'statuses', statusContext)}
            selected={filters.statuses} onToggle={value => toggle('statuses', value)} format={value => cardStatusLabels[value as CardStatus] ?? value} showCounts />}
        <div className="space-y-2"><h2 className="text-xs text-zinc-400">Device</h2>{choices('devices')}</div>
    </section>;
}
