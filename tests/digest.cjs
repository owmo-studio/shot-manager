// Reads an exported digest as an agent does: the index, then every take file it lists. Returns the takes and clips in full.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { join } = require('node:path');

exports.readExportedDigest = async (folder, contextRoot = 'Context/') => {
    const index = JSON.parse(await fs.readFile(join(folder, contextRoot, 'digest.json'), 'utf8'));
    if (index.schemaVersion < 6) return index;
    assert.equal('clips' in index, false, 'The index holds no clip details');
    const digest = { ...index, takes: {}, clips: {} };
    for (const [key, entry] of Object.entries(index.takes)) {
        const document = JSON.parse(await fs.readFile(join(folder, entry.file), 'utf8'));
        assert.equal(document.schema, 'shot-manager/take');
        assert.equal(document.key, key);
        assert.deepEqual(Object.values(entry.angles).map(angle => angle.clip).sort(), Object.keys(document.clips).sort());
        digest.takes[key] = document.take;
        Object.assign(digest.clips, document.clips);
    }
    const listed = Object.values(index.takes).map(entry => entry.file.split('/').at(-1)).sort();
    assert.deepEqual((await fs.readdir(join(folder, contextRoot, 'Takes')).catch(() => [])).sort(), listed, 'Takes/ holds exactly the listed take files');
    return digest;
};
// The same digest as Shot Manager 0.22 wrote it: one file, schema version 5.
exports.asVersion5 = ({ export: _, ...digest }) => ({ ...digest, schemaVersion: 5 });
