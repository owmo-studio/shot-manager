import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { DesktopAPI } from '../../shared/desktop';
import type { VideoShot } from '../../shared/shots';

// The Proxy toggle is a global, persisted preference (`previewProxy` in configuration.json).
// Read it once per launch and keep the latest choice here so every preview starts from it.
let savedProxy: boolean | undefined;
let loadingProxy: Promise<boolean> | undefined;
function loadProxyPreference(api: DesktopAPI) {
    loadingProxy ??= Promise.resolve().then(() => api.getConfiguration())
        .then(configuration => configuration.previewProxy === true, () => false)
        .then(value => savedProxy ??= value);
    return loadingProxy;
}

export function usePreviewMedia(video: RefObject<HTMLVideoElement | null>, shot: VideoShot, original: string, api: DesktopAPI) {
    const [available, setAvailable] = useState<boolean | null>(null);
    const [preferred, setPreferred] = useState<boolean | undefined>(savedProxy);
    const [segment, setSegment] = useState({ start: 0 });
    const offset = segment.start;
    const [duration, setDuration] = useState(shot.durationSeconds ?? 0);
    const [position, setPosition] = useState(0);
    const pending = useRef<{ time: number; play: boolean } | null>(null);
    const proxy = preferred === true && available === true;
    // Wait for whichever answer could still change the source, so a saved Proxy choice doesn't load the original first.
    const waiting = available === null ? preferred !== false : available === true && preferred === undefined;
    const source = proxy ? `shot-media://local/library/${shot.id}/proxy?start=${offset.toFixed(3)}`
        : waiting ? null : original;

    useEffect(() => {
        if (preferred !== undefined) return;
        let active = true;
        void loadProxyPreference(api).then(value => { if (active) setPreferred(value); });
        return () => { active = false; };
    }, [api, preferred]);

    useEffect(() => {
        let active = true;
        api.hasPreviewProxy(shot.id).then(found => { if (active) setAvailable(found); })
            .catch(() => { if (active) setAvailable(false); });
        return () => { active = false; };
    }, [api, shot.id]);

    useLayoutEffect(() => {
        const player = video.current!;
        if (!source) return;
        player.src = source;
        return () => {
            // Release the SMB range request or FFmpeg stream, including on seek.
            player.removeAttribute('src');
            player.load();
        };
    }, [source, segment, video]);

    function proxyStart(time: number) {
        // At the end of a clip, request its last picture rather than an empty stream.
        return Math.max(0, duration > 0 ? Math.min(time, duration - 0.001) : time);
    }

    function switchMedia(next: boolean, remember = true) {
        const player = video.current!;
        const time = pending.current?.time ?? (proxy ? offset : 0) + player.currentTime;
        pending.current = { time, play: pending.current?.play ?? !player.paused };
        setSegment({ start: next ? proxyStart(time) : 0 });
        if (remember) {
            savedProxy = next;
            api.setPreviewProxy(next).catch(error => console.error('Could not save the Proxy preference:', error));
        }
        setPreferred(next);
    }

    function seek(time: number, play = pending.current?.play ?? !video.current!.paused) {
        const player = video.current!;
        if (!proxy) { player.currentTime = time; return; }
        // A pipe cannot serve byte ranges. Request a new stream starting at the
        // requested input timestamp; keep the controls on the whole-clip timeline.
        const start = proxyStart(time);
        pending.current = { time: start, play };
        setPosition(start);
        setSegment({ start });
    }

    function updateDuration() {
        const length = video.current!.duration;
        if (Number.isFinite(length) && length > 0 && (!proxy || !duration)) setDuration(length + (proxy ? offset : 0));
    }

    function loaded() {
        const player = video.current!;
        updateDuration();
        const target = pending.current;
        pending.current = null;
        if (!target) return;
        if (!proxy) player.currentTime = target.time;
        if (target.play) void player.play().catch(() => {});
    }

    // A brief failure, such as a request made while the Library refreshes, gets one more attempt.
    const retried = useRef(false);
    function originalFailed() {
        if (proxy || retried.current) return false;
        retried.current = true;
        window.setTimeout(() => setSegment({ start: 0 }), 1000);
        return true;
    }

    function proxyFailed() {
        if (!proxy) return false;
        console.error('Proxy playback failed:', video.current?.error?.message);
        // Fall back for this shot only; a playback failure shouldn't change the saved preference.
        switchMedia(false, false);
        return true;
    }

    return { available, proxy, toggle: () => switchMedia(!proxy), seek, loaded, proxyFailed, originalFailed, updateDuration, duration, position, setPosition,
        updateTime() { if (!pending.current) setPosition((proxy ? offset : 0) + (video.current?.currentTime ?? 0)); } };
}
