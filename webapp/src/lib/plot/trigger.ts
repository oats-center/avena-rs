/**
 * Trigger detection, capture and the acquisition state machine of the live plot.
 *
 * A channel's {@link Acquisition} is `running` in free run. In a trigger mode it is
 * `prebuffering` until the buffer spans the pre-trigger window, then `armed`; a
 * crossing starts a capture (`collecting`) that becomes `holding` once complete. In
 * single-shot mode `holding` stops until the user arms again; in normal mode the
 * capture stays on screen while the trigger keeps looking for the next crossing.
 *
 * A capture holds exactly the buffered samples with `triggerTime - pre <= t <=
 * triggerTime + post`. It starts from the live buffer when the trigger fires and grows
 * with each later batch until a sample at or past `triggerTime + post` has arrived;
 * then it is complete and nothing more is added. Samples are sorted by time (see
 * `stream.ts`), so the window is found by binary search.
 *
 * The edge detector has hysteresis (see {@link findTriggerCrossing}); its state is
 * carried from batch to batch in {@link EdgeState}.
 *
 * @module
 */
import { lowerBound, upperBound, type DataPoint } from './stream';

/** Trigger settings of one channel. */
export interface TriggerSettings {
    /** Edge that fires the trigger. */
    type: 'rising' | 'falling';
    /** Level compared with the plotted values, in the channel's unit. */
    level: number;
    /** Position of the trigger in the capture window, percent from its start, 0 to 95. */
    preTriggerPercent: number;
    /** Hysteresis band in the channel's unit, or `null` for 1 % of the signal span. */
    hysteresis: number | null;
}

/** Smallest automatic hysteresis band, so a flat signal still gets one. */
export const MIN_HYSTERESIS = 1e-9;

/** What the detector needs for one batch, resolved from the settings by {@link triggerRule}. */
export interface TriggerRule {
    type: 'rising' | 'falling';
    level: number;
    /** Hysteresis band, 0 or more. */
    hysteresis: number;
    /** Capture window before the trigger, seconds. */
    preWindowSec: number;
    /** Capture window after the trigger, seconds. */
    postWindowSec: number;
    /** A longer time between two present samples counts as a gap, ms. */
    maxGapMs: number;
}

/** One trigger capture. */
export interface TriggerCapture {
    /** Samples in `[startTime, endTime]`, sorted by time. */
    data: DataPoint[];
    /** Time of the sample that fired the trigger, Unix ms. */
    triggerTime: number;
    /** `triggerTime - preWindowSec`, Unix ms. */
    startTime: number;
    /** `triggerTime + postWindowSec`, Unix ms. */
    endTime: number;
    /** Pre-trigger window, seconds, fixed when the trigger fired. */
    preWindowSec: number;
    /** Post-trigger window, seconds, fixed when the trigger fired. */
    postWindowSec: number;
    /** True once a sample at or after `endTime` has been seen. */
    complete: boolean;
}

/** Acquisition state of one channel; see the module description. */
export type Acquisition =
    | { kind: 'running' }
    | { kind: 'prebuffering' }
    | { kind: 'armed' }
    | { kind: 'collecting'; capture: TriggerCapture }
    | { kind: 'holding'; capture: TriggerCapture };

/** The free-run state. */
export const RUNNING: Acquisition = { kind: 'running' };
const PREBUFFERING: Acquisition = { kind: 'prebuffering' };
const ARMED: Acquisition = { kind: 'armed' };

/** Edge detector state carried across batches. */
export interface EdgeState {
    /**
     * The signal has been on the far side of the hysteresis band since the last
     * trigger, arming or gap, so the next sample past the level fires.
     */
    primed: boolean;
    /** Time of the last present sample, Unix ms. */
    lastTime: number;
    /** Holdoff: crossings at or before this time (Unix ms) do not fire. */
    notBefore: number;
}

/** Detector state after arming or a timeline reset: not primed, no holdoff. */
export const FRESH_EDGE: EdgeState = {
    primed: false,
    lastTime: Number.NEGATIVE_INFINITY,
    notBefore: Number.NEGATIVE_INFINITY
};

/**
 * Resolves trigger settings into the rule the detector uses.
 *
 * The capture window is the channel's X window: the trigger position (clamped to 0 to
 * 95 %) is the share of it before the trigger, the rest follows the trigger. The
 * hysteresis is the setting when given, else 1 % of `span`, at least
 * {@link MIN_HYSTERESIS}.
 *
 * @param settings - Trigger settings.
 * @param windowSec - Total capture window (the X window), seconds.
 * @param span - Size of the signal or of the fixed Y range, for the automatic hysteresis.
 * @param maxGapMs - Longest time between two samples that is not a gap, ms.
 */
export function triggerRule(
    settings: TriggerSettings,
    windowSec: number,
    span: number,
    maxGapMs: number = Number.POSITIVE_INFINITY
): TriggerRule {
    const preFraction = Math.min(0.95, Math.max(0, (settings.preTriggerPercent || 0) / 100));
    return {
        type: settings.type,
        level: settings.level,
        hysteresis: settings.hysteresis ?? Math.max(MIN_HYSTERESIS, 0.01 * span),
        preWindowSec: windowSec * preFraction,
        postWindowSec: windowSec * (1 - preFraction),
        maxGapMs
    };
}

/**
 * Returns the state of a trigger that has no capture.
 *
 * @param buffer - Live buffer, sorted by time.
 * @param rule - Trigger rule.
 * @returns `armed` when the buffer spans the pre-trigger window, else `prebuffering`.
 */
export function waitingState(buffer: DataPoint[], rule: TriggerRule): Acquisition {
    const spanned =
        buffer.length > 0 &&
        buffer[buffer.length - 1].timestamp - buffer[0].timestamp >= rule.preWindowSec * 1000;
    return spanned ? ARMED : PREBUFFERING;
}

/**
 * Finds the first trigger crossing at or after `fromIndex`.
 *
 * Rising: a sample at or below `level - hysteresis` primes the detector; once primed,
 * the first sample above `level` fires and un-primes it. Falling is the mirror (at or
 * above `level + hysteresis`, then below `level`). So noise around the level fires at
 * most once per excursion through the band, a signal that is already past the level
 * when the trigger is armed must come back first, and a sample exactly at the level
 * never fires.
 *
 * A `NaN` point (missing sample or gap marker) and a gap longer than `maxGapMs`
 * un-prime the detector: a level change that was not observed is not a crossing. A
 * crossing in the holdoff (`edge.notBefore`) or before the buffer holds the full
 * pre-trigger window is used up without firing.
 *
 * @param buffer - Live buffer, sorted by time.
 * @param fromIndex - First index not yet seen by the detector.
 * @param rule - Trigger rule.
 * @param edge - Detector state before `fromIndex`.
 * @returns Index of the crossing sample, or -1, and the detector state after it (after
 *   the whole buffer when there is none).
 */
export function findTriggerCrossing(
    buffer: DataPoint[],
    fromIndex: number,
    rule: TriggerRule,
    edge: EdgeState
): { index: number; edge: EdgeState } {
    const rising = rule.type === 'rising';
    const preMs = rule.preWindowSec * 1000;
    let { primed, lastTime } = edge;
    let index = -1;
    for (let i = Math.max(0, fromIndex); i < buffer.length; i++) {
        const { timestamp, value } = buffer[i];
        if (!Number.isFinite(value)) {
            primed = false;
            continue;
        }
        if (timestamp - lastTime > rule.maxGapMs) primed = false;
        lastTime = timestamp;
        if (rising ? value <= rule.level - rule.hysteresis : value >= rule.level + rule.hysteresis) {
            primed = true;
        } else if (primed && (rising ? value > rule.level : value < rule.level)) {
            primed = false;
            if (timestamp > edge.notBefore && timestamp - preMs >= buffer[0].timestamp) {
                index = i;
                break;
            }
        }
    }
    return { index, edge: { primed, lastTime, notBefore: edge.notBefore } };
}

/**
 * Starts a capture around a trigger from the live buffer.
 *
 * @param buffer - Live buffer, sorted by time.
 * @param triggerTime - Time of the crossing sample, Unix ms.
 * @param windows - Pre and post windows, seconds (a {@link TriggerRule} fits).
 * @returns The capture, complete if the buffer already reaches the window end.
 */
export function startCapture(
    buffer: DataPoint[],
    triggerTime: number,
    windows: { preWindowSec: number; postWindowSec: number }
): TriggerCapture {
    const startTime = triggerTime - windows.preWindowSec * 1000;
    const endTime = triggerTime + windows.postWindowSec * 1000;
    const data = buffer.slice(lowerBound(buffer, startTime), upperBound(buffer, endTime));
    const newest = buffer.length > 0 ? buffer[buffer.length - 1].timestamp : triggerTime;
    return {
        data,
        triggerTime,
        startTime,
        endTime,
        preWindowSec: windows.preWindowSec,
        postWindowSec: windows.postWindowSec,
        complete: newest >= endTime
    };
}

/**
 * Adds a new batch to an open capture.
 *
 * Only points newer than the capture's last point and not past `endTime` are added. The
 * capture is complete once any point at or past `endTime` has been seen.
 *
 * @param capture - Open capture.
 * @param chunk - Points just appended to the live buffer, sorted by time.
 * @returns A new capture object, or `capture` itself when nothing changed.
 */
export function extendCapture(capture: TriggerCapture, chunk: DataPoint[]): TriggerCapture {
    if (capture.complete || chunk.length === 0) return capture;
    const fromIndex =
        capture.data.length > 0
            ? upperBound(chunk, capture.data[capture.data.length - 1].timestamp)
            : lowerBound(chunk, capture.startTime);
    const to = upperBound(chunk, capture.endTime);
    const appended = fromIndex < to ? chunk.slice(fromIndex, to) : [];
    const complete = chunk[chunk.length - 1].timestamp >= capture.endTime;
    if (appended.length === 0 && !complete) return capture;
    return {
        ...capture,
        data: appended.length > 0 ? capture.data.concat(appended) : capture.data,
        complete
    };
}

/**
 * Advances one channel's trigger after a new batch was appended to its live buffer.
 *
 * A capture that is collecting takes the batch's samples up to its window end and
 * becomes `holding` when complete. In single-shot mode nothing else happens while there
 * is a capture. Otherwise the new samples go through the edge detector, and each
 * crossing after the previous capture's window starts a new capture from the buffer, so
 * with several crossings in one batch the last one is returned.
 *
 * A reset (the timeline jumped back) clears the detector, including the holdoff, which
 * was a time on the old timeline, and discards a capture that was still collecting,
 * since its samples will never arrive. A complete capture stays.
 *
 * @param state - Acquisition (not `running`) and detector state before the batch.
 * @param singleShot - `true` for single-shot mode, `false` for normal mode.
 * @param rule - Trigger rule.
 * @param buffer - Live buffer, sorted by time, already including the batch.
 * @param chunkStartIndex - Index in `buffer` of the batch's first point.
 * @param reset - The buffer was emptied before this batch.
 * @param chunk - Points just appended.
 * @returns The state after the batch; `acquisition` is the same object when unchanged.
 */
export function advanceTrigger(
    state: { acquisition: Acquisition; edge: EdgeState },
    singleShot: boolean,
    rule: TriggerRule,
    buffer: DataPoint[],
    chunkStartIndex: number,
    reset: boolean,
    chunk: DataPoint[]
): { acquisition: Acquisition; edge: EdgeState } {
    let { acquisition, edge } = state;
    if (reset) {
        edge = FRESH_EDGE;
        if (acquisition.kind === 'collecting') acquisition = PREBUFFERING;
    } else if (acquisition.kind === 'collecting') {
        const capture = extendCapture(acquisition.capture, chunk);
        if (capture !== acquisition.capture) {
            acquisition = { kind: capture.complete ? 'holding' : 'collecting', capture };
        }
    }

    let from = chunkStartIndex;
    while (!(singleShot && 'capture' in acquisition)) {
        const hit = findTriggerCrossing(buffer, from, rule, edge);
        edge = hit.edge;
        if (hit.index < 0) break;
        const capture = startCapture(buffer, buffer[hit.index].timestamp, rule);
        edge = { ...edge, notBefore: capture.endTime };
        acquisition = { kind: capture.complete ? 'holding' : 'collecting', capture };
        from = hit.index + 1;
    }
    if (!('capture' in acquisition)) acquisition = waitingState(buffer, rule);
    return { acquisition, edge };
}
