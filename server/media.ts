import type { FileHandle } from "node:fs/promises";
import { spawn } from "node:child_process";
import { extname } from "node:path";
import type { FastifyReply, FastifyRequest } from "fastify";

// The MOV is already open and verified. Inherit its seekable descriptor rather
// than making FFmpeg resolve a Library path a second time.
export async function sendProxyPreview(request: FastifyRequest, reply: FastifyReply, file: FileHandle, start: number, ffmpeg: string) {
    try {
        reply.type('video/mp4').header('Cache-Control', 'no-store').header('Accept-Ranges', 'none');
        if (request.method === 'HEAD' || reply.raw.destroyed) return reply.send();
        const child = spawn(ffmpeg, [
            '-nostdin', '-v', 'error', '-protocol_whitelist', 'fd', '-f', 'mov',
            '-readrate', '1.5', '-readrate_initial_burst', '2', '-noaccurate_seek', '-ss', String(start), '-fd', '3', '-i', 'fd:',
            '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-write_tmcd', '0',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
            '-threads', '2', '-fps_mode', 'passthrough', '-c:a', 'aac',
            '-movflags', '+empty_moov+default_base_moof', '-frag_duration', '250000', '-f', 'mp4', 'pipe:1'
        ], { stdio: ['ignore', 'pipe', 'ignore', file.fd] });
        const output = child.stdout!;
        const stop = () => { child.kill('SIGKILL'); };
        reply.raw.once('close', stop);
        child.once('error', error => output.destroy(error));
        child.once('close', () => reply.raw.off('close', stop));
        return reply.send(output);
    } finally { await file.close(); }
}

export async function sendVideo(request: FastifyRequest, reply: FastifyReply, file: FileHandle, path: string) {
    try {
        const info = await file.stat();
        const size = info.size;
        if (!info.isFile()) throw new Error("Not a regular file");
        const types: Record<string, string> = {
            ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime",
            ".webm": "video/webm", ".mkv": "video/x-matroska", ".mxf": "application/mxf",
            ".avi": "video/x-msvideo", ".mts": "video/mp2t", ".m2ts": "video/mp2t",
            ".wav": "audio/wav", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".m4a": "audio/mp4",
        };
        reply.type(types[extname(path).toLowerCase()] ?? "application/octet-stream");
        reply.header("Accept-Ranges", "bytes").header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
        let start = 0;
        let end = size - 1;
        const range = request.headers.range;
        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            let valid = !!match && !!(match[1] || match[2]) && size > 0;
            if (match && valid) {
                if (!match[1]) {
                    const suffix = Number(match[2]);
                    valid = Number.isSafeInteger(suffix) && suffix > 0;
                    start = Math.max(0, size - suffix);
                } else {
                    start = Number(match[1]);
                    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
                }
                valid = valid && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start < size && end >= start;
            }
            if (!valid) {
                await file.close();
                return reply.code(416).header("Content-Range", `bytes */${size}`).header("Content-Length", "0").send();
            }
            reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`);
        }
        reply.header("Content-Length", size ? end - start + 1 : 0);
        if (!size) {
            await file.close();
            return reply.send();
        }
        return reply.send(file.createReadStream({ start, end, autoClose: true }));
    } catch (error) {
        await file.close().catch(() => undefined);
        throw error;
    }
}
