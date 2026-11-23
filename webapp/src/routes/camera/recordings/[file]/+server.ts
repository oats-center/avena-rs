/**
 * One recorded camera segment, or its frame times:
 *
 * - `GET /camera/recordings/20261123T162500Z.mp4`: the MP4 file, streamed.
 * - `GET /camera/recordings/20261123T162500Z.frames.csv`: `pts_s,capture_unix_s` per
 *   frame, the capture time on the server's clock with the camera delay removed.
 *
 * 404 when recordings are not served or the segment does not exist.
 * See `$lib/server/camera-recordings`.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { error } from "@sveltejs/kit";
import { frameTimes, recordingsDir, SEGMENT_NAME } from "$lib/server/camera-recordings";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ params }) => {
    const dir = recordingsDir();
    if (!dir) error(404, "No camera recordings");
    const frames = params.file.endsWith(".frames.csv");
    const name = frames ? params.file.replace(/\.frames\.csv$/, ".mp4") : params.file;
    if (!SEGMENT_NAME.test(name)) error(404, "Not a camera segment");
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) error(404, "No such segment");
    if (frames) {
        const csv = await frameTimes(dir, name).catch((cause) => {
            console.error(`Frame times of ${name} failed:`, cause);
            error(500, "Frame times unavailable");
        });
        return new Response(csv, { headers: { "content-type": "text/csv", "cache-control": "no-store" } });
    }
    const body = Readable.toWeb(createReadStream(path)) as ReadableStream<Uint8Array>;
    return new Response(body, {
        headers: { "content-type": "video/mp4", "content-length": String(info.size), "cache-control": "no-store" }
    });
};
