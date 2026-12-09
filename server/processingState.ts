import { createHash } from 'node:crypto';
import { ingestAttributes } from '../shared/ingestion';
import type { ClipAttributes } from '../shared/organization';

export function ingestionSignature(attributes: ClipAttributes, thumbnailDigest: string) {
    const state = ingestAttributes(attributes);
    return createHash('sha256').update(JSON.stringify([state, thumbnailDigest])).digest('hex');
}
