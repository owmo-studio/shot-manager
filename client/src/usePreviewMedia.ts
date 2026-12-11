import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { DesktopAPI } from '../../shared/desktop';
import type { VideoShot } from '../../shared/shots';

export function usePreviewMedia(video: RefObject<HTMLVideoElement | null>, shot: VideoShot, original: string, api: DesktopAPI) {
    const [available, setAvailable] = useState<boolean | null>(null);
    const [preferred, setPreferred] = useState(() => sessionStorage.getItem('preview:proxy') === 'on');
    const [segment, setSegment] = useState({ start: 0 });
    const offset = segment.start;
    const [duration, setDuration] = useState(shot.durationSeconds ?? 0);
    const [position, setPosition] = useState(0);
    const pending = useRef<{ time: number; play: boolean } | null>(null);
    const proxy = preferred && available === true;
    const source = proxy ? `shot-media://local/library/${shot.id}/proxy?start=${offset.toFixed(3)}`
        : preferred && available === null ? null : original;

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

    function switchMedia(next: boolean) {
        const player = video.current!;
        const time = pending.current?.time ?? (proxy ? offset : 0) + player.currentTime;
        pending.current = { time, play: pending.current?.play ?? !player.paused };
        setSegment({ start: next ? proxyStart(time) : 0 });
        sessionStorage.setItem('preview:proxy', next ? 'on' : 'off');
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
        switchMedia(false);
        return true;
    }

    return { available, proxy, toggle: () => switchMedia(!proxy), seek, loaded, proxyFailed, originalFailed, updateDuration, duration, position, setPosition,
        updateTime() { if (!pending.current) setPosition((proxy ? offset : 0) + (video.current?.currentTime ?? 0)); } };
}
