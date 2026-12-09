/**
 * What a LabJack T7 can stream: the gains it offers, the input range of each, the
 * fastest scan rate for a gain and channel count, and the archive space a setup uses.
 *
 * @module
 */

/** Gains the T7 offers, as stored in `sensor_settings.gains`. */
export const GAINS = [1, 10, 100, 1000] as const;

/** One of {@link GAINS}. */
export type Gain = (typeof GAINS)[number];

/** Channel counts the datasheet lists, in the column order of {@link MAX_RATE}. */
const LISTED_CHANNELS = [1, 2, 4, 8];

/**
 * Fastest stream scan rate in Hz per channel at the default resolution index, by gain,
 * for 1, 2, 4 and 8 channels (T7 datasheet, table A.1.7). `null`: not supported.
 */
const MAX_RATE: Record<Gain, readonly (number | null)[]> = {
    1: [100000, 50000, 25000, 12500],
    10: [100000, 4100, 1400, 585],
    100: [100000, 850, 315, 120],
    1000: [100000, null, null, null]
};

/**
 * Reads a stored gain.
 *
 * @param gains - `sensor_settings.gains`, possibly a value the T7 does not offer.
 * @returns The gain when it is one of {@link GAINS}, else 1.
 */
export function streamGain(gains: unknown): Gain {
    return GAINS.find((gain) => gain === Number(gains)) ?? 1;
}

/**
 * Input range of a gain.
 *
 * @param gains - Stored gain (read with {@link streamGain}).
 * @returns `±10 V` for gain 1, `±1 V`, `±0.1 V` and `±0.01 V` for 10, 100 and 1000.
 */
export function inputRange(gains: unknown): string {
    return `±${10 / streamGain(gains)} V`;
}

/**
 * Fastest scan rate the T7 can stream.
 *
 * A channel count the datasheet does not list uses the next larger listed count, which
 * is the lower rate. Above 8 channels the 8-channel rate is scaled by `8 / channels`
 * and rounded down. No channels counts as one.
 *
 * @param gain - Stored gain (read with {@link streamGain}).
 * @param channels - Number of enabled channels.
 * @returns Scans per second per channel, or `null` when the gain cannot stream that
 *   many channels (gain 1000 with more than one).
 */
export function maxScanRate(gain: unknown, channels: number): number | null {
    const row = MAX_RATE[streamGain(gain)];
    const column = LISTED_CHANNELS.findIndex((listed) => channels <= listed);
    if (column >= 0) return row[column];
    const eight = row[row.length - 1];
    return eight === null ? null : Math.floor((eight * 8) / channels);
}

/**
 * Archive bytes per sample, measured on stored Parquet files of this system: LabJack
 * volts compress to 0.84; vibrating-wire frequencies, noisy in every bit, to 4.8.
 */
const BYTES_PER_SAMPLE = { labjack: 0.84, vwire: 4.8 };

/**
 * Estimates the archive space a setup uses.
 *
 * @param scanRateHz - Scans per second per channel.
 * @param channels - Number of enabled channels (gauges, for a vibrating-wire device).
 * @param vwire - True for a vibrating-wire device.
 * @returns Gigabytes (10⁹ bytes) per day.
 */
export function gigabytesPerDay(scanRateHz: number, channels: number, vwire = false): number {
    return (scanRateHz * channels * BYTES_PER_SAMPLE[vwire ? 'vwire' : 'labjack'] * 86400) / 1e9;
}
