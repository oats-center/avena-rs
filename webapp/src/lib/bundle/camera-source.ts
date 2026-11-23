/**
 * Camera recordings for the download bundle, fetched from this webapp's own
 * `/camera/recordings` routes (see `routes/camera/recordings`).
 *
 * @module
 */
import { frameFile, type CameraSegment, type CameraSource } from './bundle';

/** Throws with the route's status when a response is not OK. */
function check(response: Response, what: string): Response {
    if (!response.ok) throw new Error(`Camera ${what} failed (HTTP ${response.status})`);
    return response;
}

/** A {@link CameraSource} over HTTP, same origin. */
export const httpCameraSource: CameraSource = {
    async list(startIso, endIso, signal) {
        const query = new URLSearchParams({ start: startIso, end: endIso });
        const response = check(await fetch(`/camera/recordings?${query}`, { signal, cache: 'no-store' }), 'list');
        return (await response.json()) as CameraSegment[];
    },
    async video(name, signal) {
        const response = check(await fetch(`/camera/recordings/${encodeURIComponent(name)}`, { signal, cache: 'no-store' }), name);
        if (!response.body) throw new Error(`Camera ${name} has no body`);
        return response.body;
    },
    async frames(name, signal) {
        const file = frameFile(name);
        return (await check(await fetch(`/camera/recordings/${encodeURIComponent(file)}`, { signal, cache: 'no-store' }), file)).text();
    }
};
