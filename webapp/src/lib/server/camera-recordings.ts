/**
 * The camera's recorded segments on this server, for the download bundle.
 *
 * Off unless the server sets `CAMERA_RECORDINGS_DIR`: a folder of 5-minute MP4 segments
 * named by their UTC start, `YYYYMMDDTHHMMSSZ.mp4` (apt-box's camera recorder). The
 * capture time of every frame comes from `CAMERA_FRAME_TIMES`, a command that is given
 * `--dir <folder> --times <segment>` and prints one `pts_s,capture_unix_s` line per
 * frame (apt-box's `camera-frame.py`, which removes the measured camera delay).
 *
 * @module
 */
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { env } from "$env/dynamic/private";

const run = promisify(execFile);

/** A segment file name: `20261123T162500Z.mp4`. */
export const SEGMENT_NAME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.mp4$/;

/** One recorded segment. */
export interface Segment {
    /** File name, e.g. `20261123T162500Z.mp4`. */
    name: string;
    /** First frame, Unix ms (from the name). */
    start: number;
    /** Next segment's start, or the file's last change for the newest one; Unix ms. */
    end: number;
    /** Size, bytes. */
    bytes: number;
}

/** The recordings folder, or `null` when recordings are not served. */
export function recordingsDir(): string | null {
    return env.CAMERA_RECORDINGS_DIR || null;
}

/**
 * Start of a segment from its name.
 *
 * @param name - Segment file name.
 * @returns Unix ms, or `null` when the name is not a segment's.
 */
export function segmentStart(name: string): number | null {
    const m = SEGMENT_NAME.exec(name);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

/**
 * Lists the segments that overlap a time range, oldest first.
 *
 * A segment runs from its own start to the next one's (the recorder starts a new file
 * every 5 minutes, and on every restart); the newest runs to its file's last change.
 *
 * @param dir - Recordings folder.
 * @param from - Range start, Unix ms.
 * @param to - Range end, Unix ms.
 */
export async function segmentsBetween(dir: string, from: number, to: number): Promise<Segment[]> {
    const named = (await readdir(dir))
        .map((name) => ({ name, start: segmentStart(name) }))
        .filter((s): s is { name: string; start: number } => s.start !== null)
        .sort((a, b) => a.start - b.start);
    const out: Segment[] = [];
    for (let i = 0; i < named.length; i++) {
        const { name, start } = named[i];
        const next = named[i + 1]?.start;
        if (start >= to || (next !== undefined && next <= from)) continue;
        const info = await stat(join(dir, name));
        const end = next ?? info.mtimeMs;
        if (end <= from) continue;
        out.push({ name, start, end, bytes: info.size });
    }
    return out;
}

/**
 * The capture time of every frame of a segment, as CSV with a header.
 *
 * @param dir - Recordings folder.
 * @param name - Segment file name (checked against {@link SEGMENT_NAME} by the caller).
 * @returns `pts_s,capture_unix_s` and one line per frame.
 * @throws When `CAMERA_FRAME_TIMES` is unset or the command fails.
 */
export async function frameTimes(dir: string, name: string): Promise<string> {
    const command = env.CAMERA_FRAME_TIMES?.trim();
    if (!command) throw new Error("CAMERA_FRAME_TIMES is not set");
    const [program, ...args] = command.split(/\s+/);
    const { stdout } = await run(program, [...args, "--dir", dir, "--times", name], { maxBuffer: 16 << 20 });
    return `pts_s,capture_unix_s\n${stdout}`;
}
