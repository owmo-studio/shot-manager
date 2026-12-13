import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { judgeTags, type Evidence } from './tagJudge';
import { findWorkerTool } from './transcript';

export const visionModel = 'qwen3-vl:4b-instruct';
const model = 'qwen3:4b-instruct';
export class TranscriptAnalyzer {
    onWarning?: (message: string) => void;
    lastWarning?: string;
    private models = new Map<string, string>();
    modelIdentity(name: string) { return this.models.get(name) ?? name; }
    private generation = 0;
    private child?: ChildProcess;
    private address?: string;
    private startup?: Promise<string>;

    private start(directory: string) {
        const child = spawn('ollama', ['serve'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env,
            OLLAMA_HOST: '127.0.0.1:0', OLLAMA_MODELS: directory, OLLAMA_NUM_PARALLEL: '1', OLLAMA_NO_CLOUD: '1', OLLAMA_NOPRUNE: '1' } });
        this.child = child;
        const lines = createInterface({ input: child.stderr });
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => { child.kill(); reject(new Error('Ollama startup timed out.')); }, 15000);
            lines.on('line', line => {
                const match = /Listening on (127\.0\.0\.1:\d+) \(version /.exec(line);
                if (!match || this.child !== child) return;
                clearTimeout(timer);
                this.address = 'http://' + match[1];
                resolve(this.address);
            });
            child.once('error', reject);
            child.once('close', () => {
                clearTimeout(timer);
                lines.close();
                if (this.child === child) { this.child = undefined; this.address = undefined; this.startup = undefined; }
                reject(new Error('Ollama stopped before startup.'));
            });
        });
    }

    async available({ startServer = true } = {}) {
        const generation = this.generation;
        const directory = process.env.SHOT_MANAGER_OLLAMA_MODELS ?? join(process.cwd(), 'resources', 'Ollama');
        let warning: string | undefined;
        try {
            const missing: string[] = [];
            if (!await findWorkerTool('ollama')) missing.push('ollama');
            const verified = new Map<string, string>();
            for (const required of [model, visionModel]) {
                const path = join(directory, 'manifests', 'registry.ollama.ai', 'library', ...required.split(':'));
                try {
                    const bytes = await readFile(path);
                    const manifest = JSON.parse(bytes.toString('utf8'));
                    if (!Array.isArray(manifest.layers) || !manifest.layers.length) throw new Error('Invalid manifest.');
                    for (const blob of [manifest.config, ...manifest.layers]) {
                        if (!/^sha256:[a-f0-9]{64}$/.test(blob.digest)) throw new Error('Invalid digest.');
                        const file = await stat(join(directory, 'blobs', blob.digest.replace(':', '-')));
                        if (!file.isFile() || file.size !== blob.size) throw new Error('Incomplete blob.');
                    }
                    verified.set(required, required + '@sha256:' + createHash('sha256').update(bytes).digest('hex'));
                } catch { missing.push(required); }
            }
            if (generation !== this.generation) return false;
            this.models = verified;
            if (missing.length) warning = 'Missing Ollama components: ' + missing.join(', ');
            else if (startServer) {
                const address = this.address ?? await (this.startup ??= this.start(directory));
                const res = await fetch(address + '/api/version', { signal: AbortSignal.timeout(30000), redirect: 'error' });
                if (!res.ok) throw new Error('Ollama HTTP ' + res.status);
            }
        } catch (error) {
            warning = `Could not check Ollama on this Mac. ${error instanceof Error ? error.message : String(error)}`;
        }
        if (generation !== this.generation) return false;
        if (warning && warning !== this.lastWarning) this.onWarning?.(warning);
        this.lastWarning = warning;
        return !warning;
    }

    async describeFrame(path: string, signal: AbortSignal) {
        const optionalText = { type: ['string', 'null'] };
        const content = await this.generate(visionModel,
            'Describe only what is visible in this single image for a video editor. Description: one concise sentence naming the subject, setting and visible action. ' +
            'Framing: a short cinematography-style phrase describing how tight or wide the view is and what it frames. Angle: a short phrase describing where the camera is relative to the subject, ' +
            'such as front-facing at eye level, from a low angle, from the side, from above, or from behind. ' +
            'Say over-the-shoulder only when the back of a foreground person\'s head or shoulder is visible in the image; a person facing the lens with nobody in front of them is front-facing, even when looking away. ' +
            'When the subject\'s own arm reaches toward the lens, they are holding the camera: say it is a handheld selfie view. ' +
            'Use natural wording, not codes. For a software capture describe the screen layout; leave angle null if there is no physical viewpoint. If you cannot tell, use null. Do not infer camera movement.',
            { type: 'object', required: ['description', 'framing', 'angle'], additionalProperties: false,
                properties: { description: { type: 'string' }, framing: optionalText, angle: optionalText } },
            'Inspect this frame.', signal, [(await readFile(path)).toString('base64')]);
        const frame = JSON.parse(content);
        if (typeof frame?.description !== 'string' || !frame.description.trim()) throw new Error('Vision model returned no description.');
        const descriptor = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
        return { description: frame.description.trim() as string, framing: descriptor(frame.framing), angle: descriptor(frame.angle) };
    }

    async summarize(evidence: Evidence[], signal: AbortSignal) {
        return judgeTags(evidence, (prompt, schema, input) => this.generate(model, prompt, schema, input, signal));
    }

    private async generate(selectedModel: string, instructions: string, schema: object, input: string, signal: AbortSignal, images?: string[]) {
        signal.throwIfAborted();
        const directory = process.env.SHOT_MANAGER_OLLAMA_MODELS ?? join(process.cwd(), 'resources', 'Ollama');
        const address = this.address ?? await (this.startup ??= this.start(directory));
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
        const budgets = [1400, 4096];
        for (const budget of budgets) {
            deadline.throwIfAborted();
            const res = await fetch(address + '/api/chat', { method: 'POST', redirect: 'error',
                signal: deadline, headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: selectedModel, format: schema, stream: false, think: false, truncate: false, keep_alive: '10m',
                    options: { temperature: 0, seed: 42, num_ctx: 16384, num_predict: budget },
                    messages: [{ role: 'system', content: instructions }, { role: 'user', content: input, images }] }) });
            if (!res.ok) {
                // Ollama explains a failure, such as a runner crash, in the body's error field.
                const body = await res.text().catch(() => '');
                let detail = body;
                try { const parsed = JSON.parse(body); if (typeof parsed?.error === 'string') detail = parsed.error; }
                catch { /* Report the raw body. */ }
                detail = detail.replace(/\s+/g, ' ').trim().slice(0, 500);
                throw new Error(selectedModel + ' returned HTTP ' + res.status + (detail ? ': ' + detail : ''));
            }
            const data = await res.json() as { done: boolean; done_reason: string; message?: { content: string } };
            if (data.done && data.done_reason === 'length') continue;
            if (!data.done || data.done_reason !== 'stop' || typeof data.message?.content !== 'string')
                throw new Error(selectedModel + ' returned an incomplete result.');
            return data.message.content;
        }
        throw new Error(selectedModel + ' reached its ' + budgets.at(-1) + '-token output limit without finishing.');
    }

    stop() {
        this.generation++;
        this.lastWarning = undefined;
        this.child?.kill();
        this.child = undefined; this.address = undefined; this.startup = undefined;
    }
}
