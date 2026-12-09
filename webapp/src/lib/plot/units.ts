/**
 * Which unit a live-plot channel's values are in, from its calibration.
 *
 * The plot shows calibrated values (see `stream.ts`). A channel with the identity
 * calibration shows raw LabJack volts. A calibrated channel shows values in the unit
 * stored with its calibration (`calibrations[ch].unit`); configs written before
 * calibrations carried a unit fall back to the channel's `measurement_units` entry
 * (see `resolveCalibrationUnit`).
 *
 * @module
 */
import { RAW_UNIT, resolveCalibrationUnit, type CalibrationSpec } from '../calibration';
import { channelsOf, inputName, rawUnit, type ChannelFields } from '../labjack-config';
import { geophoneResponse } from './quantity';

/** Unit description of one channel, from {@link describeChannelUnit}. */
export interface ChannelUnitInfo {
    /** Unit of the plotted values, for the axis title, Latest, threshold and badges. */
    unit: string;
    /** `true` when a non-identity calibration converts the raw volts. */
    calibrated: boolean;
    /** Short tag, e.g. `raw volts` or `calibrated → kPa`. */
    tag: string;
    /** Set when the unit of the values is not known or not what the config says. */
    warning?: string;
}

/**
 * Describes the unit of a channel's plotted values.
 *
 * - Identity calibration: values are raw volts, so the unit is `V`. A configured unit
 *   other than `V` (possible only in older configs) is reported in `warning`, since
 *   the values are not in it.
 * - Any other calibration: the unit from {@link resolveCalibrationUnit}. Only an older
 *   config whose calibration has no unit and whose `measurement_units` entry is blank
 *   or `V` has none; the values are then labelled `V` and `warning` asks for the unit
 *   to be set in the LabJack config.
 *
 * @param calibration - Normalized calibration of the channel.
 * @param measurementUnit - The channel's `measurement_units` entry, if any.
 * @returns The unit, whether the values are calibrated, a tag and an optional warning.
 */
export function describeChannelUnit(
    calibration: CalibrationSpec,
    measurementUnit: string | undefined | null,
    raw: string = RAW_UNIT
): ChannelUnitInfo {
    if (calibration.type === 'identity') {
        const configured = (measurementUnit ?? '').trim();
        const rawName = raw === RAW_UNIT ? 'raw volts' : `raw ${raw}`;
        const warning = configured && configured !== raw
            ? `The configured unit is ${configured}, but the channel has no calibration, so values are ${rawName}.`
            : undefined;
        return { unit: raw, calibrated: false, tag: rawName, warning };
    }

    const unit = resolveCalibrationUnit(calibration, measurementUnit, raw);
    if (unit === undefined) {
        return {
            unit: raw,
            calibrated: true,
            tag: `calibrated: ${calibration.type} → unit not set`,
            warning: 'This channel has a calibration but no unit. Edit the LabJack config and choose the unit the calibration converts to.'
        };
    }
    return { unit, calibrated: true, tag: `calibrated → ${unit}` };
}

/**
 * Describes the unit of one channel of a config, from its row in `channelsOf` (see
 * {@link describeChannelUnit}).
 *
 * @param settings - `sensor_settings` of the config, or `null` before it loads.
 * @param channel - LabJack channel number.
 * @returns The unit description. Raw volts before the config loads and for a channel
 *   that is not enabled.
 */
export function channelUnitInfo(settings: ChannelFields | null | undefined, channel: number): ChannelUnitInfo {
    const row = settings ? channelsOf(settings).find((candidate) => candidate.channel === channel) : undefined;
    return describeChannelUnit(row?.calibration ?? { type: 'identity' }, row?.unit, rawUnit(settings, channel));
}

/** One enabled channel as the plot page lists it, from {@link plotChannels}. */
export interface PlotChannel {
    /** LabJack channel number. */
    channel: number;
    /** Name shown in the rail, tiles and readouts. */
    name: string;
    /** Unit of the plotted values. */
    unit: string;
    /** Name of the CSS variable with the channel's colour, e.g. `--s0`. */
    colorVar: string;
    /** `true` for a geophone: its velocity is response-corrected and can be shown as deflection. */
    geophone: boolean;
}

/**
 * Returns the name a channel is shown by: its configured name, else its input name
 * (`AIN<n>`, `VW<n>`, `T<n>`, see `inputName`).
 *
 * @param row - The channel's row from `channelsOf`.
 * @param settings - The device's settings, which say what kind of input it is.
 */
export function channelName(row: { channel: number; name?: string }, settings?: ChannelFields | null): string {
    return row.name?.trim() || inputName(settings, row.channel);
}

/**
 * Lists the enabled channels of a config for the plot page, sorted by channel number.
 * Colours go by position in the list (`--s0` to `--s7`, then again from `--s0`).
 *
 * @param settings - `sensor_settings` of the config.
 */
export function plotChannels(settings: ChannelFields): PlotChannel[] {
    return channelsOf(settings).map((row, index) => ({
        channel: row.channel,
        name: channelName(row, settings),
        unit: describeChannelUnit(row.calibration, row.unit, rawUnit(settings, row.channel)).unit,
        colorVar: `--s${index % 8}`,
        geophone: geophoneResponse(row) !== null
    }));
}
