/**
 * Lists the camera segments that overlap a time range:
 * `GET /camera/recordings?start=<RFC 3339>&end=<RFC 3339>` answers
 * `[{ name, start, end, bytes }]` (times Unix ms), oldest first. 404 when the server
 * serves no recordings (`CAMERA_RECORDINGS_DIR` unset); 400 for a bad range.
 * See `$lib/server/camera-recordings`.
 */
import { error, json } from "@sveltejs/kit";
import { recordingsDir, segmentsBetween } from "$lib/server/camera-recordings";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url }) => {
    const dir = recordingsDir();
    if (!dir) error(404, "No camera recordings");
    const from = Date.parse(url.searchParams.get("start") ?? "");
    const to = Date.parse(url.searchParams.get("end") ?? "");
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) error(400, "start and end must be times, end after start");
    return json(await segmentsBetween(dir, from, to), { headers: { "cache-control": "no-store" } });
};
