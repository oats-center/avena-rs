/**
 * Builds `calibration.json` of the download bundle: what each channel is, how its
 * values were made, and the constants of the processing.
 *
 * @module
 */
import { FLOOR_DAMPING } from '../derive';
import { ACCEPT_RESIDUAL, JUDGE_LOWPASS_HZ, MAINS_HZ } from '../dip-fit';
import { describeFilters } from '../filter-settings';
import { DESPIKE_WINDOW_MS, ELEVEN_NINE_HZ, MAX_FILLED_GAP_SAMPLES, TEMPLATE_MEMORY_S, TEN_HZ } from '../filters';
import { channelsOf, inputName, inputSummary, rawUnit, type LabJackConfig } from '../labjack-config';
import { correctionFloorHz, DEFLECTION_UNIT, geophoneResponse } from '../plot/quantity';
import { channelName } from '../plot/units';
import { streamGain } from '../rate-limit';
import {
    EVENT_AFTER_SECONDS,
    EVENT_BEFORE_SECONDS,
    EVENT_FACTOR,
    EVENT_JOIN_SECONDS,
    EVENT_MIN_CHANNELS,
    EVENT_MIN_PEAK_MM_S,
    EVENT_RMS_SECONDS,
    GAP_PERIODS,
    type Processed
} from './process';

/** Version and commit of the app that made the bundle; `null` where unknown. */
export interface BuildInfo {
    version: string | null;
    commit: string | null;
}

/** What {@link buildCalibrationInfo} is given. */
export interface CalibrationInfoInput {
    config: LabJackConfig;
    /** Channels of the download. */
    channels: number[];
    /** Start of the range, RFC 3339 UTC. */
    startIso: string;
    /** End of the range, RFC 3339 UTC. */
    endIso: string;
    /** IANA time zone the range was chosen in. */
    timeZone: string;
    build: BuildInfo;
    /** Names of the files in the bundle. */
    files: string[];
    /** The processing result; `null` when the bundle holds no processed data. */
    processed: Processed | null;
}

/**
 * Builds the content of `calibration.json`.
 *
 * @param input - The config, the range and, when data was processed, its result.
 * @returns A plain object for `JSON.stringify`.
 */
export function buildCalibrationInfo(input: CalibrationInfoInput): Record<string, unknown> {
    const { config, processed } = input;
    const sensor = config.sensor_settings;
    const wanted = new Set(input.channels);
    const rows = channelsOf(sensor).filter((row) => wanted.has(row.channel));
    return {
        device: {
            name: config.labjack_name,
            asset_number: config.asset_number,
            site_id: config.site_id ?? null,
            box_id: config.box_id ?? null,
            source_id: config.source_id ?? null
        },
        rate_hz: processed ? processed.rate.fs : sensor.scan_rate_hz,
        rate_configured_hz: sensor.scan_rate_hz,
        rate_measured_hz: processed?.rate.measuredHz ?? null,
        gain: sensor.vwire ? null : streamGain(sensor.gains),
        input_range: inputSummary(sensor),
        time_range: { start: input.startIso, end: input.endIso },
        time_zone: input.timeZone,
        app: input.build,
        files: input.files,
        channels: rows.map((row) => {
            const done = processed?.channels.find((channel) => channel.row.channel === row.channel);
            const geophone = geophoneResponse(row);
            return {
                input: inputName(sensor, row.channel),
                channel: row.channel,
                name: channelName(row, sensor),
                sensor_type: row.format,
                // The configuration's calibration, applied here to the raw values. The
                // exporter's `calibrated_value` column uses the one stored with the archive.
                calibration: row.calibration,
                unit: row.unit ?? row.calibration.unit ?? rawUnit(sensor, row.channel),
                filters: row.filters ?? null,
                filters_applied: done?.plan?.active ? describeFilters(row.filters) : '',
                filters_skipped: done?.plan?.skipped ?? [],
                response_correction: geophone
                    ? {
                          f0_hz: geophone.f0,
                          damping: geophone.damping,
                          floor_hz: correctionFloorHz(geophone.f0),
                          floor_damping: FLOOR_DAMPING,
                          applied: done ? done.corrected : null
                      }
                    : null,
                deflection_unit: geophone ? DEFLECTION_UNIT : null,
                samples: done ? done.times.length : null,
                gaps: done ? done.gaps.length : null,
                rows_dropped: done ? done.dropped : null,
                quiet_rms: done?.quietRms ?? null
            };
        }),
        events: processed
            ? processed.events.map((event) => ({
                  event: event.n,
                  first_loud: new Date(event.loudStartMs).toISOString(),
                  last_loud: new Date(event.loudEndMs).toISOString(),
                  window_start: new Date(event.fromMs).toISOString(),
                  window_end: new Date(event.toMs).toISOString()
              }))
            : null,
        processing: {
            filters: {
                order: 'despike, remove 10 Hz, remove 11.9 Hz (raw volts); calibration; high-pass, low-pass',
                direction: 'causal (forward only)',
                despike_window_ms: DESPIKE_WINDOW_MS,
                square_wave_hz: [TEN_HZ, ELEVEN_NINE_HZ],
                template_memory_s: TEMPLATE_MEMORY_S,
                highpass_lowpass: '2nd-order Butterworth',
                max_filled_gap_samples: MAX_FILLED_GAP_SAMPLES
            },
            gap_periods: GAP_PERIODS,
            events: {
                rms_window_s: EVENT_RMS_SECONDS,
                loud_factor: EVENT_FACTOR,
                min_channels: EVENT_MIN_CHANNELS,
                join_s: EVENT_JOIN_SECONDS,
                window_before_s: EVENT_BEFORE_SECONDS,
                window_after_s: EVENT_AFTER_SECONDS,
                min_peak_mm_s: EVENT_MIN_PEAK_MM_S
            },
            deflection: {
                method:
                    'per pulse, a dip (pulse or Gaussian shape) passed through the geophone response, the noise filters and the response correction, ' +
                    'fitted with offset, slope and mains hum; depth by least squares, shape by grid search and Nelder-Mead',
                shapes: ['pulse: u^k exp(k (1 - u)), u = (t - onset) / rise', 'gauss: exp(-((t - centre) / width)^2 / 2)'],
                judged_below_hz: JUDGE_LOWPASS_HZ,
                mains_hz: MAINS_HZ,
                accept_residual: ACCEPT_RESIDUAL,
                unit: DEFLECTION_UNIT
            }
        }
    };
}
