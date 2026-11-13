/**
 * The view stream: a thinned copy of a fast device's live data, for plots over a slow
 * link.
 *
 * The link to a site carries about 200 kB/s; six channels at 10 kHz need about
 * 500 kB/s, so a plot of the full-rate stream falls behind without limit. When the
 * scan rate is above {@link VIEW_MAX_HZ} the streamer therefore also publishes each
 * channel on a view subject (`viewLabJackChannelSubject` in `subjects.ts`): low-pass
 * filtered, then every `D`-th sample, `D` = {@link viewDecimation}. View messages are
 * ordinary `Scan`s with the decimated interval and rate, and sample times already
 * corrected for the filter delay. The archive, and so every download, keeps the full
 * rate.
 *
 * A streamer older than this publishes no view stream. {@link ViewWatchdog} notices
 * that, and the subscriber then uses the live subjects at the full rate.
 *
 * @module
 */

/** Highest rate of a view stream, and the highest scan rate without one, Hz. */
export const VIEW_MAX_HZ = 2000;

/** How long live data may arrive without any view data before the view stream is given up, ms. */
export const VIEW_FALLBACK_MS = 3000;

/**
 * A longer time between two {@link ViewWatchdog.expired} calls means the caller was
 * suspended (a background tab), and the wait starts again, ms.
 */
const SUSPENDED_AFTER_MS = 1500;

/**
 * Returns the decimation factor of a device's view stream.
 *
 * @param rateHz - Configured scan rate.
 * @returns `ceil(rate / VIEW_MAX_HZ)`; 1 (no view stream) at or below
 *   {@link VIEW_MAX_HZ} and for a rate that is not a positive finite number.
 *
 * @example
 * ```ts
 * viewDecimation(2000);  // 1
 * viewDecimation(2500);  // 2
 * viewDecimation(10000); // 5
 * ```
 */
export function viewDecimation(rateHz: number): number {
    // Same rule as the streamer, including its tolerance for a rounding error in the rate.
    const ratio = rateHz / VIEW_MAX_HZ - 1e-6;
    if (!Number.isFinite(rateHz) || ratio <= 1) return 1;
    return Math.ceil(ratio);
}

/**
 * Returns the sample rate of the data a live plot of a device receives.
 *
 * @param rateHz - Configured scan rate.
 * @returns `rate / viewDecimation(rate)`: the rate itself up to {@link VIEW_MAX_HZ},
 *   above it the view stream's rate (10 kHz gives 2000, 5 kHz gives 1666.7).
 */
export function viewRateHz(rateHz: number): number {
    return rateHz / viewDecimation(rateHz);
}

/** Which stream of a device a subscriber receives. */
export type LiveSource = 'view' | 'live';

/**
 * Why a subscriber uses its {@link LiveSource}.
 * - `rate`: decided by the scan rate (view above {@link VIEW_MAX_HZ}, else live).
 * - `no-view-data`: the rate calls for the view stream, but the streamer sent live data
 *   and no view data, so the subscriber went back to the live subjects.
 */
export type LiveSourceReason = 'rate' | 'no-view-data';

/**
 * Decides when a subscriber of view subjects must give up on them.
 *
 * The subscriber also takes one message from a live subject (a `max: 1`
 * subscription). That message proves the streamer is publishing; if no view message
 * has arrived {@link VIEW_FALLBACK_MS} after it, the streamer has no view stream. A
 * device that publishes nothing at all never expires the watchdog: there is nothing to
 * fall back to, and a streamer that starts later is judged then.
 *
 * Time while the connection is down, or while the caller was suspended, does not
 * count.
 */
export class ViewWatchdog {
    /** A view message arrived: the view stream exists, and the watchdog never expires. */
    viewSeen = false;
    private liveSeenAt: number | null = null;
    private checkedAt: number | null = null;

    /** Notes that a view message arrived. */
    sawView(): void {
        this.viewSeen = true;
    }

    /**
     * Notes that a live message arrived; the first one starts the wait.
     *
     * @param now - Current time, ms.
     */
    sawLive(now: number): void {
        if (this.liveSeenAt === null) this.liveSeenAt = now;
    }

    /**
     * Tells whether to give up on the view stream. Call it regularly (several times a
     * second).
     *
     * @param now - Current time, ms, same clock as {@link ViewWatchdog.sawLive}.
     * @param connected - Whether the connection is up.
     * @returns `true` once live data has been arriving for {@link VIEW_FALLBACK_MS}
     *   of connected time without any view message.
     */
    expired(now: number, connected: boolean = true): boolean {
        if (this.viewSeen) return false;
        const suspended = this.checkedAt !== null && now - this.checkedAt > SUSPENDED_AFTER_MS;
        this.checkedAt = now;
        if (this.liveSeenAt === null) return false;
        if (!connected || suspended) {
            this.liveSeenAt = now;
            return false;
        }
        return now - this.liveSeenAt >= VIEW_FALLBACK_MS;
    }
}
