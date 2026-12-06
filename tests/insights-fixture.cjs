// Publish the same three sidecars as a remote Worker in tests that exercise readers.
const fs = require('node:fs');
const { join } = require('node:path');
function completeAnalysis(library, id, transcript) {
    const file = suffix => join(library, id + '.' + suffix);
    if (transcript) fs.writeFileSync(file('transcript.json'), JSON.stringify(transcript));
    const proxy = fs.statSync(file('proxy.mov'), { bigint: true });
    const stage = result => ({status: 'complete', model: 'fixture', result});
    const report = {version: 1, recipe: 'shot-analysis-v1', fingerprint: id, status: 'complete',
        proxyIdentity: [BigInt.asUintN(64,proxy.ino),proxy.size,proxy.mtimeNs].join(':'), durationMs: 1000, timebase: 'milliseconds-from-first-picture',
        dialogue: stage({outcome: 'no-spoken-dialogue', cues: []}), sounds: stage({outcome:'no-findings',windows:[]}),
        visual: stage({frames:[{timeMs:0, description:'Blue frame.'}]}), synthesis: stage({findings:[],tags:[]}), warnings:[]};
    fs.writeFileSync(file('insights.json'), JSON.stringify(report));
    fs.writeFileSync(file('analyzing.json'), JSON.stringify({version:1,requests:{},recipe:report.recipe,inputIdentity:report.proxyIdentity,completed:true,hasInsights:true}));
}
function publishPeerProxy(library, id) {
    const { execFileSync } = require('node:child_process');
    execFileSync('ffmpeg', ['-v','error','-i',join(library,id+'.source.mp4'),'-c:v','prores_ks','-profile:v','0',
        join(library,id+'.proxy.mov')], {env:{...process.env,PATH:process.env.PATH+':/opt/homebrew/bin:/usr/local/bin'}});
}
module.exports = { completeAnalysis, publishPeerProxy };
