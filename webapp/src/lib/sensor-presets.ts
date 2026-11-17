/**
 * Sensor presets of the device setup screen: for each sensor type in `SENSOR_TYPES`,
 * the calibration its parameters produce and the filters it starts with.
 *
 * A preset stores nothing of its own. Its parameters are read back from the channel's
 * calibration, so a channel set up here and one edited by hand are the same data.
 *
 * @module
 */
import { RAW_UNIT, type CalibrationSpec } from "./calibration";
import { findSensorType, type ChannelConfig } from "./labjack-config";

/** Parameters of a geophone, from its data sheet. */
export interface GeophoneInputs {
    /** Output per unit of ground velocity, V/(m/s). */
    sensitivity: number;
    /** Natural frequency, Hz. */
    f0: number;
    /** Damping ratio. */
    damping: number;
}

/** Geophone parameters a new geophone channel starts with. */
export const GEOPHONE_DEFAULTS: Readonly<GeophoneInputs> = Object.freeze({ sensitivity: 28.4, f0: 10, damping: 0.7 });

/**
 * Builds the calibration that turns a geophone's output voltage into ground velocity.
 *
 * `mm/s = 1000 * raw / sensitivity`. The natural frequency and damping are stored with
 * the calibration for a later response correction; they do not change the values.
 *
 * @param inputs - Sensitivity, natural frequency and damping.
 * @returns A linear calibration in mm/s, or `null` when an input is not a finite number
 *   or the sensitivity is 0.
 */
export function geophoneCalibration(inputs: GeophoneInputs): CalibrationSpec | null {
    const { sensitivity, f0, damping } = inputs;
    if (![sensitivity, f0, damping].every(Number.isFinite) || sensitivity === 0) return null;
    return { type: "linear", a: 1000 / sensitivity, b: 0, unit: "mm/s", f0, damping };
}

/**
 * Reads a geophone's parameters back from its calibration.
 *
 * @param calibration - Calibration of a geophone channel.
 * @returns The sensitivity (from the slope, to 10 significant digits), natural
 *   frequency and damping; {@link GEOPHONE_DEFAULTS} for whatever is not stored.
 */
export function geophoneInputs(calibration: CalibrationSpec): GeophoneInputs {
    if (calibration.type !== "linear") return { ...GEOPHONE_DEFAULTS };
    return {
        sensitivity: calibration.a === 0 ? GEOPHONE_DEFAULTS.sensitivity : Number((1000 / calibration.a).toPrecision(10)),
        f0: calibration.f0 ?? GEOPHONE_DEFAULTS.f0,
        damping: calibration.damping ?? GEOPHONE_DEFAULTS.damping
    };
}

/**
 * Changes a channel's sensor type and gives it that type's starting setup.
 *
 * - `voltage`: identity (raw volts).
 * - `geophone`: {@link GEOPHONE_DEFAULTS} in mm/s, and a 1 Hz high-pass.
 * - `strain`, `pressure`, `moisture`: `1·x + 0` in the type's first unit (µε, kPa,
 *   % VWC), to be replaced with the sensor's own numbers.
 * - `custom` and types not in `SENSOR_TYPES`: the calibration the channel has, or
 *   `1·x + 0` in volts when it has none.
 *
 * The filters are replaced with the new type's defaults (only the geophone has any), so
 * a filter one preset added does not stay behind on another type. Filters set by hand
 * after the change are kept, and choosing the type the channel already has changes
 * nothing.
 *
 * @param row - The channel.
 * @param format - New `data_formats` value.
 * @returns A new row; `row` is not modified.
 */
export function withSensorType(row: ChannelConfig, format: string): ChannelConfig {
    if (format === row.format) return row;
    const { unit: _stale, filters: _replaced, ...rest } = row;
    const unit = findSensorType(format)?.units[0];
    if (format === "voltage") return { ...rest, format, calibration: { type: "identity", unit: RAW_UNIT } };
    if (format === "geophone") {
        return { ...rest, format, calibration: geophoneCalibration(GEOPHONE_DEFAULTS)!, filters: { highpass_hz: 1 } };
    }
    if (unit) return { ...rest, format, calibration: { type: "linear", a: 1, b: 0, unit } };
    const kept: CalibrationSpec = row.calibration.type === "identity" ? { type: "linear", a: 1, b: 0, unit: RAW_UNIT } : row.calibration;
    return { ...rest, format, calibration: kept };
}

/**
 * Copies one channel's calibration and filters to every channel of the same sensor
 * type ("Apply to all geophones").
 *
 * @param rows - Enabled channels.
 * @param from - Channel whose setup is copied.
 * @returns New rows; names and other sensor types are unchanged.
 */
export function copyToSameType(rows: ChannelConfig[], from: ChannelConfig): ChannelConfig[] {
    return rows.map((row) => {
        if (row.channel === from.channel || row.format !== from.format) return row;
        const { unit: _stale, filters: _replaced, ...rest } = row;
        return { ...rest, calibration: { ...from.calibration }, ...(from.filters && { filters: { ...from.filters } }) };
    });
}
