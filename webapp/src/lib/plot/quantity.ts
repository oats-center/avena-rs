/**
 * What a geophone channel shows on the live plot page: velocity with the response
 * correction applied as the samples arrive, or the deflection of a capture.
 *
 * The maths is in `../derive.ts` (correction) and `../dip-fit.ts` (deflection). This
 * module decides which channels it applies to, runs the correction in the live path
 * ({@link LiveResponseCorrection}, called by `drainChannelQueue` after the noise
 * filters) and fits a capture's dips ({@link captureDipFit}). A geophone has
 * deflection only where a dip fits.
 *
 * @module
 */
import type { CalibrationSpec } from '../calibration';
import { DEFAULT_DAMPING, DEFAULT_F0_HZ, FLOOR_DAMPING, FLOOR_HZ, ResponseFilter, responseCorrection } from '../derive';
import { fitDips, type DipChain, type DipFitResult } from '../dip-fit';
import { MAX_FILLED_GAP_SAMPLES, type FilterPlan } from '../filters';
import type { DataPoint } from './stream';

/** What the plot draws for geophone channels. */
export type Quantity = 'velocity' | 'deflection';

/** Unit of a geophone's calibrated values; the only one the setup form offers. */
export const VELOCITY_UNIT = 'mm/s';
/** Unit of a deflection trace. */
export const DEFLECTION_UNIT = 'µm';

/**
 * Returns the response parameters of a geophone channel.
 *
 * @param row - The channel's sensor type (`data_formats` entry) and calibration.
 * @returns Natural frequency and damping, from the calibration or else the defaults
 *   of `derive.ts`; `null` for any channel that is not a geophone with a linear
 *   calibration in mm/s, or whose stored parameters are not above 0.
 */
export function geophoneResponse(row: { format: string; calibration: CalibrationSpec }): { f0: number; damping: number } | null {
    const calibration = row.calibration;
    if (row.format !== 'geophone' || calibration.type !== 'linear' || calibration.unit !== VELOCITY_UNIT) return null;
    const f0 = calibration.f0 ?? DEFAULT_F0_HZ;
    const damping = calibration.damping ?? DEFAULT_DAMPING;
    return f0 > 0 && damping > 0 ? { f0, damping } : null;
}

/** Shortest capture whose dips are fitted, seconds. */
export const MIN_DEFLECTION_WINDOW_S = 0.5;

/**
 * Tells whether deflection can be shown: in a trigger mode, where there is a capture
 * to fit, with a window long enough to hold a dip.
 *
 * @param triggerMode - Normal or Single.
 * @param windowSec - Time window, seconds.
 */
export function deflectionAvailable(triggerMode: boolean, windowSec: number): boolean {
    return triggerMode && windowSec >= MIN_DEFLECTION_WINDOW_S;
}

/**
 * Frequency a geophone's response is corrected down to: {@link FLOOR_HZ}, or its own
 * natural frequency when that is lower.
 *
 * @param f0 - Natural frequency of the geophone, Hz.
 */
export function correctionFloorHz(f0: number): number {
    return Math.min(FLOOR_HZ, f0);
}

/**
 * Tells whether the response correction runs at a sample rate: only at four times the
 * corner frequencies or more.
 *
 * @param fs - Sample rate, Hz.
 * @param f0 - Natural frequency of the geophone, Hz.
 */
export function correctionRuns(fs: number, f0: number): boolean {
    return fs >= 4 * Math.max(f0, correctionFloorHz(f0));
}

/**
 * Response correction of one geophone channel in the live path.
 *
 * Every point about to enter the channel's buffer is corrected in place: `value`, and
 * on a channel with noise filters both `filtered` and `unfiltered`, each through its
 * own filter, so the Filtered / Raw switch keeps working on stored points.
 *
 * The correction goes down to {@link FLOOR_HZ}, or to the geophone's own natural
 * frequency when that is lower. A filter's first sample sets it to the steady state for
 * that value, so an offset does not start with a step. A missing sample leaves the
 * state alone; after more than {@link MAX_FILLED_GAP_SAMPLES} missing sample
 * intervals, a stream reset or a change of sample rate, the filters start over. At a
 * sample rate under four times the corner frequencies nothing is corrected.
 */
export class LiveResponseCorrection {
    /** Filters of the calibrated and of the noise-filtered value; `null` when the rate is too low. */
    private filters: [ResponseFilter, ResponseFilter] | null = null;
    private started: [boolean, boolean] = [false, false];
    private intervalMs = 0;
    private lastTimestamp: number | null = null;

    /**
     * @param f0 - Natural frequency of the geophone, Hz.
     * @param damping - Damping ratio of the geophone.
     */
    constructor(
        readonly f0: number,
        readonly damping: number
    ) {}

    /** Forgets the filter state, for a gap or a buffer that starts over. */
    reset(): void {
        this.started = [false, false];
        this.lastTimestamp = null;
    }

    private step(which: 0 | 1, x: number): number {
        const filter = this.filters![which];
        if (!Number.isFinite(x)) return Number.NaN;
        if (!this.started[which]) {
            filter.reset(x);
            this.started[which] = true;
        }
        return filter.process(x);
    }

    /**
     * Corrects points in place, in order.
     *
     * @param points - Points about to be appended to the channel's buffer.
     * @param intervalMs - Sample interval of the batch they came with, ms.
     * @param showFiltered - Whether `value` carries `filtered` (else `unfiltered`) on
     *   points that have both.
     */
    apply(points: DataPoint[], intervalMs: number, showFiltered: boolean): void {
        if (!(intervalMs > 0)) return;
        if (intervalMs !== this.intervalMs) {
            this.intervalMs = intervalMs;
            const fs = 1000 / intervalMs;
            const floor = correctionFloorHz(this.f0);
            const make = () => new ResponseFilter(responseCorrection(fs, this.f0, this.damping, floor, FLOOR_DAMPING));
            this.filters = correctionRuns(fs, this.f0) ? [make(), make()] : null;
            this.reset();
        }
        if (!this.filters) return;
        const longGapMs = (MAX_FILLED_GAP_SAMPLES + 1.5) * intervalMs;
        for (const point of points) {
            // A gap marker or a missing sample: nothing to correct, and no time passes.
            if (!Number.isFinite(point.filtered === undefined ? point.value : point.unfiltered)) continue;
            if (this.lastTimestamp !== null && point.timestamp - this.lastTimestamp > longGapMs) this.reset();
            this.lastTimestamp = point.timestamp;
            if (point.filtered === undefined) {
                point.value = this.step(0, point.value);
                continue;
            }
            point.unfiltered = this.step(0, point.unfiltered ?? Number.NaN);
            point.filtered = this.step(1, point.filtered);
            point.value = showFiltered ? point.filtered : point.unfiltered;
        }
    }
}

/**
 * What a geophone's values went through, for fitting its dips.
 *
 * @param response - Natural frequency and damping (from {@link geophoneResponse}).
 * @param fs - Sample rate of the values, Hz.
 * @param plan - The noise filters that ran on the values, or `null`.
 * @returns The chain: the response correction where it runs at this rate, and the
 *   plan's high- and low-pass.
 */
export function dipChain(response: { f0: number; damping: number }, fs: number, plan: FilterPlan | null): DipChain {
    return {
        fs,
        f0: response.f0,
        damping: response.damping,
        correctionFloorHz: correctionRuns(fs, response.f0) ? correctionFloorHz(response.f0) : null,
        highpassHz: plan?.highpassHz ?? 0,
        lowpassHz: plan?.lowpassHz ?? 0
    };
}

/**
 * Fits the dips of one geophone capture (see `../dip-fit.ts`). The sample rate is taken
 * from the samples' own times.
 *
 * @param points - Velocity in mm/s over the capture window, sorted by time, as shown.
 * @param response - The geophone's natural frequency and damping.
 * @param plan - The noise filters applied to the shown values, or `null`.
 * @returns The fitted deflection, or `null` when the window holds a gap or a missing
 *   sample, or no pulse in it fits a dip.
 */
export function captureDipFit(
    points: DataPoint[],
    response: { f0: number; damping: number },
    plan: FilterPlan | null
): DipFitResult | null {
    const count = points.length;
    if (count < 2) return null;
    const spanMs = points[count - 1].timestamp - points[0].timestamp;
    if (!(spanMs > 0)) return null;
    const velocity = new Float64Array(count);
    for (let i = 0; i < count; i++) velocity[i] = points[i].value;
    return fitDips(velocity, dipChain(response, ((count - 1) * 1000) / spanMs, plan));
}

/**
 * Pairs deflection values with the times of the samples they came from.
 *
 * @param points - The capture's samples.
 * @param values - The `curve` of {@link captureDipFit} for the same samples.
 * @returns A trace for the plot.
 */
export function deflectionTrace(points: DataPoint[], values: Float64Array): DataPoint[] {
    const trace = new Array<DataPoint>(values.length);
    for (let i = 0; i < values.length; i++) trace[i] = { timestamp: points[i].timestamp, value: values[i] };
    return trace;
}

/**
 * Returns the largest absolute value.
 *
 * @param values - Any numbers.
 * @returns The peak; 0 for an empty list.
 */
export function peakOf(values: ArrayLike<number>): number {
    let peak = 0;
    for (let i = 0; i < values.length; i++) {
        const size = Math.abs(values[i]);
        if (size > peak) peak = size;
    }
    return peak;
}
