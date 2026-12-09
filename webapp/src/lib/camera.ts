/**
 * Plays a live fragmented-MP4 camera stream in a `<video>` through Media Source
 * Extensions. Two sources feed the same player:
 *
 * - {@link playNatsCamera}: an edge box's camera over NATS (the `camera` service in
 *   rust-ljm), through the leaf link and central, like the live data.
 * - {@link playLiveMp4}: the webapp's own `/camera` route, for a server that relays a
 *   camera next to it (`PUBLIC_CAMERA=1`).
 *
 * Playback stays near the newest frame: more than {@link CATCH_UP_FROM_SECONDS}
 * behind it plays slightly faster until it has caught up, and more than
 * {@link MAX_LAG_SECONDS} behind (a slow link delivers in bursts) it jumps forward.
 * Already-played video beyond {@link KEEP_SECONDS} is removed so memory stays flat.
 * When the stream ends, stalls or fails it reconnects after {@link RETRY_MS}, until
 * stopped.
 */
import { createInbox, type NatsConnection } from "@nats-io/nats-core";

/** Seconds behind the newest buffered frame before playback jumps forward. */
export const MAX_LAG_SECONDS = 1.5;

/** Seconds behind the newest buffered frame before playback speeds up. */
export const CATCH_UP_FROM_SECONDS = 0.4;

/** Playback rate while catching up: fast enough to close a gap, too small to notice. */
export const CATCH_UP_RATE = 1.15;

/** Seconds of already-played video kept in the buffer. */
export const KEEP_SECONDS = 10;

/** Delay before reconnecting after the stream ends or fails, in ms. */
const RETRY_MS = 2000;

/** Interval between keepalives to the box while watching, in ms. */
const KEEPALIVE_MS = 5000;

/** Longest wait for the box's first frames after a start request, in ms. */
const START_TIMEOUT_MS = 20_000;

/** Longest gap between frames before the stream counts as stalled, in ms. */
const STALL_MS = 6000;

/**
 * Decides whether playback should jump to stay live.
 *
 * @param currentTime - The video's playback position, in seconds.
 * @param bufferedStart - Start of the buffered range, in seconds.
 * @param bufferedEnd - End of the buffered range, in seconds.
 * @returns The position to jump to (just before the newest frame), or `null` to keep
 *   playing: when playback is inside the buffer and at most {@link MAX_LAG_SECONDS}
 *   behind its end.
 *
 * @example
 * liveSeekTarget(10, 0, 11) // null
 * liveSeekTarget(10, 0, 14) // 13.8
 * liveSeekTarget(0, 2.5, 3) // 2.8 (the stream does not start at 0)
 */
export function liveSeekTarget(
    currentTime: number,
    bufferedStart: number,
    bufferedEnd: number
): number | null {
    if (currentTime >= bufferedStart && bufferedEnd - currentTime <= MAX_LAG_SECONDS) return null;
    return Math.max(bufferedStart, bufferedEnd - 0.2);
}

/**
 * Picks the playback rate for a lag behind the newest buffered frame.
 *
 * @param lagSeconds - Newest buffered time minus the playback position.
 * @returns {@link CATCH_UP_RATE} above {@link CATCH_UP_FROM_SECONDS}, else 1.
 */
export function catchUpRate(lagSeconds: number): number {
    return lagSeconds > CATCH_UP_FROM_SECONDS ? CATCH_UP_RATE : 1;
}

/**
 * Decides which live fragments from the box are appended, given their sequence
 * numbers (`Avena-Seq`, counting up by one) and keyframe marks (`Avena-Key`).
 *
 * Fragments already sent in the start reply are skipped. After a missing fragment
 * nothing is appended until the next keyframe, because the frames in between would
 * decode wrongly.
 */
export class FrameGate {
    /** Sequence of the newest fragment appended, or the start reply's end. */
    private last: number;
    /** True after a missing fragment, until a keyframe arrives. */
    private waitingForKey = false;

    /** @param replayEnd - The start reply's `Avena-Seq`: the newest fragment it held. */
    constructor(replayEnd: number) {
        this.last = replayEnd;
    }

    /**
     * @param seq - The fragment's sequence number.
     * @param key - Whether it starts with a keyframe.
     * @returns Whether to append it.
     *
     * @example
     * const gate = new FrameGate(10);
     * gate.accept(10, false) // false: already in the start reply
     * gate.accept(11, false) // true
     * gate.accept(13, false) // false: 12 is missing
     * gate.accept(14, true)  // true: a keyframe
     */
    accept(seq: number, key: boolean): boolean {
        if (seq <= this.last) return false;
        if (seq !== this.last + 1) this.waitingForKey = true;
        this.last = seq;
        if (this.waitingForKey && !key) return false;
        this.waitingForKey = false;
        return true;
    }
}

/**
 * Asks whether a box has a camera, without starting it.
 *
 * @param connection - Connection to central NATS.
 * @param prefix - The box's camera subjects, from {@link "subjects"!cameraVideoPrefix}.
 * @returns True when the box's `camera` service answered within 3 s.
 */
export async function hasNatsCamera(connection: NatsConnection, prefix: string): Promise<boolean> {
    try {
        await connection.request(`${prefix}.info`, new Uint8Array(), { timeout: 3000 });
        return true;
    } catch {
        return false;
    }
}

/**
 * Starts playing a box's camera over NATS into `video` and keeps it live until stopped.
 *
 * @param video - The element to play into; it should be muted so autoplay is allowed.
 * @param connection - Connection to central NATS.
 * @param prefix - The box's camera subjects, from {@link "subjects"!cameraVideoPrefix}.
 * @param onLive - Called with `true` once frames are playing and `false` while
 *   (re)connecting.
 * @returns A function that stops playback and reconnecting; the box stops its relay
 *   once keepalives stop.
 */
export function playNatsCamera(
    video: HTMLVideoElement,
    connection: NatsConnection,
    prefix: string,
    onLive: (live: boolean) => void
): () => void {
    return keepPlaying((signal) => natsStreamOnce(video, connection, prefix, signal, onLive), onLive);
}

/**
 * Starts playing `url` into `video` and keeps it live until stopped.
 *
 * @param video - The element to play into; it should be muted so autoplay is allowed.
 * @param url - A same-origin URL serving fragmented MP4 with its codecs in the
 *   `Content-Type` header.
 * @param onLive - Called with `true` once frames are playing and `false` while
 *   (re)connecting.
 * @returns A function that stops playback, ends the request and stops reconnecting.
 */
export function playLiveMp4(
    video: HTMLVideoElement,
    url: string,
    onLive: (live: boolean) => void
): () => void {
    return keepPlaying((signal) => httpStreamOnce(video, url, signal, onLive), onLive);
}

/** Runs `once` again after {@link RETRY_MS} whenever it ends, until stopped. */
function keepPlaying(once: (signal: AbortSignal) => Promise<void>, onLive: (live: boolean) => void): () => void {
    const abort = new AbortController();
    void (async () => {
        while (!abort.signal.aborted) {
            try {
                await once(abort.signal);
            } catch (err) {
                if (!abort.signal.aborted) console.warn("Camera stream interrupted:", err);
            }
            onLive(false);
            await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
    })();
    return () => abort.abort();
}

/** Plays one connection of the HTTP stream until it ends, fails or is aborted. */
async function httpStreamOnce(
    video: HTMLVideoElement,
    url: string,
    signal: AbortSignal,
    onLive: (live: boolean) => void
): Promise<void> {
    const response = await fetch(url, { signal, cache: "no-store" });
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !response.body) throw new Error(`camera stream unavailable (${response.status})`);
    const reader = response.body.getReader();
    async function* chunks(): AsyncGenerator<Uint8Array> {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) return;
            yield value;
        }
    }
    await playChunks(video, type, chunks(), signal, onLive);
}

/**
 * Plays one session of a box's camera over NATS: subscribes to its frames, asks it to
 * start, plays the start reply (init segment and the frames since the newest
 * keyframe), then the live frames. Ends when the box restarts its stream, the frames
 * stall, or on abort.
 */
async function natsStreamOnce(
    video: HTMLVideoElement,
    connection: NatsConnection,
    prefix: string,
    signal: AbortSignal,
    onLive: (live: boolean) => void
): Promise<void> {
    // Subscribe before asking, so no frame falls between the reply and the live ones.
    const frames = connection.subscribe(`${prefix}.frames`);
    const inbox = createInbox();
    const replies = connection.subscribe(inbox);
    const keepalive = setInterval(() => connection.publish(`${prefix}.keepalive`), KEEPALIVE_MS);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let stalled = false;
    const close = () => {
        frames.unsubscribe();
        replies.unsubscribe();
    };
    // Unsubscribing ends whichever `for await` below is waiting.
    const arm = (ms: number) => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
            stalled = true;
            close();
        }, ms);
    };
    signal.addEventListener("abort", close, { once: true });
    try {
        await connection.flush();
        connection.publish(`${prefix}.start`, new Uint8Array(), { reply: inbox });
        arm(START_TIMEOUT_MS);

        let type = "";
        const replay: Uint8Array[] = [];
        let replayEnd: number | null = null;
        for await (const message of replies) {
            const kind = message.headers?.get("Avena-Kind");
            if (kind === "init") type = message.headers?.get("Content-Type") ?? "";
            if (kind === "end") {
                const failure = message.headers?.get("Avena-Error");
                if (failure) throw new Error(failure);
                replayEnd = Number(message.headers?.get("Avena-Seq"));
                break;
            }
            replay.push(message.data);
        }
        replies.unsubscribe();
        if (replayEnd === null || !type) {
            throw new Error(stalled ? "camera did not answer" : "camera start reply incomplete");
        }

        const gate = new FrameGate(replayEnd);
        async function* chunks(): AsyncGenerator<Uint8Array> {
            yield* replay;
            arm(STALL_MS);
            for await (const message of frames) {
                arm(STALL_MS);
                // A new init segment: the box restarted its stream; start again.
                if (message.headers?.get("Avena-Kind") === "init") return;
                const seq = Number(message.headers?.get("Avena-Seq"));
                if (gate.accept(seq, message.headers?.get("Avena-Key") === "1")) yield message.data;
            }
        }
        await playChunks(video, type, chunks(), signal, onLive);
        if (stalled) throw new Error("camera frames stopped");
    } finally {
        clearInterval(keepalive);
        clearTimeout(watchdog);
        signal.removeEventListener("abort", close);
        close();
    }
}

/**
 * Appends fragmented-MP4 `chunks` of MIME `type` to a new MediaSource on `video`, and
 * keeps playback live (see the module docs), until the chunks end or `signal` aborts.
 *
 * @throws When the type is not playable or appending fails.
 */
async function playChunks(
    video: HTMLVideoElement,
    type: string,
    chunks: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    onLive: (live: boolean) => void
): Promise<void> {
    if (!MediaSource.isTypeSupported(type)) throw new Error(`unplayable camera stream (${type})`);
    const media = new MediaSource();
    const objectUrl = URL.createObjectURL(media);
    video.src = objectUrl;
    try {
        await nextEvent(media, "sourceopen");
        const buffer = media.addSourceBuffer(type);
        for await (const chunk of chunks) {
            if (signal.aborted) return;
            buffer.appendBuffer(chunk as Uint8Array<ArrayBuffer>);
            await nextEvent(buffer, "updateend");
            if (!buffer.buffered.length) continue;
            const start = buffer.buffered.start(0);
            const end = buffer.buffered.end(buffer.buffered.length - 1);
            const seek = liveSeekTarget(video.currentTime, start, end);
            if (seek !== null) video.currentTime = seek;
            video.playbackRate = catchUpRate(end - video.currentTime);
            if (video.currentTime - start > 2 * KEEP_SECONDS) {
                buffer.remove(start, video.currentTime - KEEP_SECONDS);
                await nextEvent(buffer, "updateend");
            }
            if (video.paused) await video.play().catch(() => undefined);
            onLive(!video.paused);
        }
    } finally {
        URL.revokeObjectURL(objectUrl);
        video.removeAttribute("src");
        video.load();
    }
}

/** Resolves on the next `type` event of `target`. */
function nextEvent(target: EventTarget, type: string): Promise<void> {
    return new Promise((resolve) => target.addEventListener(type, () => resolve(), { once: true }));
}
