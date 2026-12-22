import { readResolveTimecode } from './resolveTimecode';
import { basename, dirname, extname, join } from 'node:path';
import type { ExportFormatter } from './exportPlan';
import { keyAudioLabels, roleName } from '../shared/organization';

// Columns use Shot Manager's own field labels, so a Resolve import template maps each one directly.
// "Rating" is Resolve's built-in star field; Rank stays in its own column.
const names = ['File Name', 'Clip Directory', 'Clip Name'];
const attributes = ['Brand', 'Series', 'Production', 'Scene', 'Sequence', 'Shot', 'Take', 'Camera', 'Key audio', 'Rank', 'Role', 'Notes', 'Tags'];
const columns = [...names, 'Start TC', 'End TC', ...attributes];
// Before 0.22 there were no Series and Key audio columns.
const earlierAttributes = attributes.filter(column => column !== 'Series' && column !== 'Key audio');
// Before 0.18 the Brand column was Identity and the Production column was Project.
const legacyAttributes = earlierAttributes.map(column => column === 'Brand' ? 'Identity' : column === 'Production' ? 'Project' : column);
// Earlier layouts used Resolve's built-in fields. Rows from them are carried over by column name.
const previousAttributes = ['Description', 'Scene', 'Camera #', 'Good Take', 'Comments', 'Keywords',
    'Identity', 'Project', 'Sequence', 'Shot', 'Take', 'Camera', 'Rank'];
const previousLayouts = [[...names, 'Start TC', 'End TC', ...earlierAttributes],
    [...names, ...previousAttributes], [...names, 'Start TC', 'End TC', ...previousAttributes],
    // Before Role, and before 0.18 renamed Identity and Project.
    [...names, 'Start TC', 'End TC', ...legacyAttributes.filter(column => column !== 'Role')], [...names, 'Start TC', 'End TC', ...legacyAttributes]];
const widest = Math.max(columns.length, ...previousLayouts.map(layout => layout.length));
const previousNames: Record<string, string> = { Description: 'Scene', Comments: 'Notes', Keywords: 'Tags', Identity: 'Brand', Project: 'Production' };
// Resolve fails filename matching when ordinary values are unnecessarily quoted.
// Quote only fields that need CSV escaping, as in Resolve's own metadata export.
const csvCell = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

// CSV fields may contain commas, escaped quotes, or embedded line breaks.
function readRows(content: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [], cell = '', quoted = false, closed = false;
    const invalid = () => new Error('Export metadata CSV is invalid or has different columns. The file has been preserved.');
    const field = () => { row.push(cell); cell = ''; closed = false; if (row.length > widest) throw invalid(); };
    const record = () => { field(); rows.push(row); row = []; };
    const text = content.replace(/^\uFEFF/, '');
    for (let i = 0; i < text.length; i++) {
        const character = text[i];
        if (quoted) {
            if (character === '"') {
                if (text[i + 1] === '"') { cell += '"'; i++; }
                else { quoted = false; closed = true; }
            } else cell += character;
        } else if (character === ',') field();
        else if (character === '\r' || character === '\n') {
            record(); if (character === '\r' && text[i + 1] === '\n') i++;
        } else if (character === '"' && !cell && !closed) quoted = true;
        else {
            if (closed || character === '"') throw invalid();
            cell += character;
        }
    }
    if (quoted) throw invalid();
    if (row.length || cell || closed) record();
    const header = rows.shift();
    const previous = previousLayouts.some(layout => JSON.stringify(header) === JSON.stringify(layout));
    if (!header || (!previous && JSON.stringify(header) !== JSON.stringify(columns))) throw invalid();
    if (rows.some(row => row.length !== header.length || !row[0])) throw invalid();
    if (!previous) return rows;
    // Layouts with a Description column kept the scene there, and left Resolve's own Scene field blank.
    const position = new Map(header.map((column, index): [string, number] => [previousNames[column] ?? column, index])
        .filter(([, index]) => header[index] !== 'Scene' || !header.includes('Description')));
    return rows.map(row => columns.map(column => position.has(column) ? row[position.get(column)!] : ''));
}

export const resolveFormatter: ExportFormatter = {
    id: 'resolve',
    mediaFields: readResolveTimecode,
    clip(metadata, extension) {
        const originalExtension = extname(metadata.originalFilename);
        const originalStem = metadata.originalFilename.slice(0, metadata.originalFilename.length - originalExtension.length);
        const source = `Media/${metadata.id}.${extension}`, proxy = `Media/Proxy/${metadata.id}.mov`;
        const clipName = [metadata.brand, metadata.production, metadata.scene, metadata.camera, originalStem].filter(Boolean).join(' · ');
        return { id: metadata.id, source, proxy,
            fields: { 'Clip Name': clipName, Brand: metadata.brand ?? '', Series: metadata.series ?? '', Production: metadata.production ?? '', Scene: metadata.scene,
                Sequence: metadata.sequence, Shot: metadata.shot, Take: metadata.take?.toString() ?? '', Camera: metadata.camera,
                'Key audio': metadata.keyAudio ? keyAudioLabels[metadata.keyAudio] : '', Rank: metadata.rank ?? '', Role: metadata.role ? roleName(metadata.role) : '', Notes: metadata.notes, Tags: metadata.tags.join(', ') } };
    },
    manifest(clips, destination, existing, dropped = []) {
        const rows = new Map((existing === undefined ? [] : readRows(existing)).map(row => [row[0], row]));
        for (const name of dropped) rows.delete(name);
        // Resolve matches a row by the media's own filename and folder.
        for (const clip of clips) {
            const name = basename(clip.source), directory = join(destination, dirname(clip.source));
            rows.set(name, columns.map(column => column === 'File Name' ? name : column === 'Clip Directory' ? directory : clip.fields[column] ?? ''));
        }
        return [columns, ...rows.values()].map(row => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
    },
};
