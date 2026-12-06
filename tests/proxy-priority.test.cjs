// Independent clients share a temporary Library and no user configuration.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { join, resolve } = require('node:path');
const sleep = ms => new Promise(done => setTimeout(done, ms));
(async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(require('node:os').tmpdir(), 'shot-worker-lease-')));
    try {
        const entry = join(root, 'entry.ts');
        await fs.writeFile(entry, ['server/libraryProcessing.ts', 'server/library.ts','server/transcript.ts'].map(file =>
            'export * from ' + JSON.stringify(resolve(file)) + ';').join('\n'));
        const built = await (await import('vite')).build({ configFile: false, logLevel: 'silent',
            build: { ssr: true, write: false, rollupOptions: { input: entry, output: { format: 'cjs' } } } });
        const loaded = new (require('node:module'))(__filename, module); loaded.paths = module.paths;
        loaded._compile(built.output.find(chunk => chunk.isEntry).code, __filename);
        const { ProcessingStore, readProcessing, inspectLibrary } = loaded.exports;
        const library = join(root, 'library'); await fs.mkdir(library);
        const inspect = () => inspectLibrary(library);
        const location = await inspect(), id = '1'.repeat(64), a = randomUUID(), b = randomUUID();
        await fs.writeFile(join(library, id + '.metadata.json'), '{}');
        const clients = [new ProcessingStore(inspect, 500), new ProcessingStore(inspect, 500)];
        const change = (i, action, token, ...args) => clients[i].change(location, id, action, token, ...args);
        const record = () => readProcessing(location, id);
        assert.equal(await record(), undefined);
        // A different process holds the same exclusive open used over SMB.
        // Killing it must release the mutex without removing or replacing it.
        const { spawn, spawnSync } = require('node:child_process');
        const { once } = require('node:events');
        const holder = spawn('/usr/bin/perl', ['-MFcntl=:DEFAULT,O_EXLOCK', '-e',
            'sysopen(my $fh, $ARGV[0], O_RDWR|O_CREAT|O_EXLOCK, 0600) or die $!; $|=1; print "locked"; sleep 10',
            join(library, '.' + id + '.processing.lock')]);
        let pending;
        try {
            await once(holder.stdout, 'data');
            pending = change(0, 'request', a);
            const other = '2'.repeat(64);
            assert.equal(await clients[1].change(location, other, 'queue', b), true,
                'A busy shot cannot block another shot from entering the queue');
            assert.equal(await record(), undefined, 'Contender cannot mutate while the mutex is held');
        } finally { holder.kill('SIGKILL'); }
        assert.equal(await pending, true, 'Waiting transaction can proceed after holder exit');
        await Promise.all([change(0, 'request', a), change(1, 'request', b)]);
        await change(0, 'withdraw', a);
        assert.deepEqual(Object.keys((await record()).requests), [b], 'Cancel only withdraws this export');
        const acquired = await Promise.all([change(0, 'claim', a), change(1, 'claim', b)]);
        assert.equal(acquired.filter(Boolean).length, 1);
        const owner = acquired[0] ? a : b, successor = acquired[0] ? b : a;
        assert.equal(await change(0, 'renew', owner, '42'), true);
        assert.equal((await record()).claim.percent, 42);
        await sleep(550);
        assert.equal(await change(1, 'claim', successor), true);
        for (const action of ['renew','release','publish','fail'])
            assert.equal(await change(0, action, owner), false, 'Stale owner cannot ' + action);
        assert.equal((await record()).claim.token, successor);
        assert.equal((await record()).claim.percent, undefined);
        await change(1, 'fail', successor, 'Fixture failure');
        assert.equal((await record()).error, 'Fixture failure');
        await change(0, 'queue', a);
        assert.equal((await record()).error, undefined);
        const analysis = new ProcessingStore(inspect, 500, 'analysis');
        const source = id + '.source.mp4';
        await fs.writeFile(join(library,source),'original bytes');
        assert.equal(await analysis.change(location,id,'claim',a,'',source),false, 'Analysis waits for the proxy');
        await fs.writeFile(join(library,id+'.proxy.mov'),'completed proxy');
        assert.ok(await analysis.change(location,id,'claim',a,'',source));
        assert.equal(await analysis.change(location,id,'claim',b,'',source),false);
        await sleep(550);
        assert.ok(await analysis.change(location,id,'claim',b,'',source));
        for (const action of ['renew','checkpoint','merge-tags','finish-analysis','fail','release'])
            assert.equal(await analysis.change(location,id,action,a),false);
        assert.ok(await analysis.change(location,id,'release',b));
        const smb = { ...location, mount: 'test:smbfs' };
        assert.deepEqual(await readProcessing(smb, id), await record(), 'SMB reader returns the complete shared record');
        // Simulate a share refusing the final rename, after the helper staged its JSON.
        const queued = '3'.repeat(64);
        const peerTemp = queued + '.transcribing.' + b + '.123.tmp';
        await fs.writeFile(join(library, peerTemp), 'peer');
        const refused = spawnSync('/usr/bin/perl', [
            '-e', `use Errno qw(EBUSY);
                BEGIN { *CORE::GLOBAL::rename = sub { $! = EBUSY; return 0 } }
                do (shift @ARGV); die $@ if $@;`,
            '--', resolve('server/processingRecord.pl'), 'smb', library, location.identity, queued, 'transcript', 'queue', a, '500'
        ], { encoding: 'utf8' });
        assert.equal(refused.status, 76, refused.stderr);
        assert.match(refused.stderr, /Could not publish the transcript queue record/);
        assert.deepEqual((await fs.readdir(library)).filter(name => name.startsWith(queued) && name.endsWith('.tmp')),
            [peerTemp], 'Failed publication removes only its own staging file');
        assert.equal(await fs.readFile(join(library, peerTemp), 'utf8'), 'peer');
        const recordPath = join(library, id + '.processing.json');
        await fs.writeFile(recordPath, '{"version":1,"requests":{}');
        const smbStore = new ProcessingStore(async () => smb);
        await assert.rejects(readProcessing(smb, id));
        await assert.rejects(smbStore.change(smb, id, 'queue', a));
        assert.equal(await fs.readFile(recordPath, 'utf8'), '{"version":1,"requests":{}', 'Damaged records are preserved');
        // A directory occupying the old path after a disconnect is a different Library.
        await fs.rename(library, library + '-offline'); await fs.mkdir(library);
        await assert.rejects(change(0, 'claim', a), /Library changed/);
        assert.deepEqual(await fs.readdir(library), []);
        console.log('PASS: competing claims, exporter-specific priority, expiry, stale-owner fencing, error recovery and directory replacement.');
    } finally { await fs.rm(root,{recursive:true,force:true}); }
})().catch(error => { console.error(error); process.exitCode = 1; });
