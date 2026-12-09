/**
 * Sensor presets of the device setup screen: for each sensor type in `SENSOR_TYPES`,
 * the calibration its parameters produce and the filters it starts with.
 *
 * A preset stores nothing of its own. Its parameters are read back from the channel's
 * calibration, so a channel set up here and one edited by hand are the same data.
 *
 * @module
 */
import { MICROSTRAIN, RAW_UNIT, type CalibrationSpec } from "./calibration";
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

/** Parameters of a vibrating-wire strain gauge. */
export interface VwStrainInputs {
    /** Gauge factor G, µε per (Hz²/1000). */
    factor: number;
    /** Frequency at zero strain, Hz: the reading when the gauge was installed. */
    zeroHz: number;
}

/** Strain parameters a new vibrating-wire strain channel starts with (Geokon 4000). */
export const VW_STRAIN_DEFAULTS: Readonly<VwStrainInputs> = Object.freeze({ factor: 4.062, zeroHz: 1000 });

/**
 * Builds the calibration that turns a vibrating-wire gauge's frequency into strain:
 * `µε = G·(f² − f0²)/1000`, the polynomial `[−G·f0²/1000, 0, G/1000]`.
 *
 * @returns The calibration in µε, or `null` when an input is not a finite number.
 */
export function vwStrainCalibration({ factor, zeroHz }: VwStrainInputs): CalibrationSpec | null {
    if (![factor, zeroHz].every(Number.isFinite)) return null;
    return { type: "polynomial", coeffs: [(-factor * zeroHz * zeroHz) / 1000, 0, factor / 1000], unit: MICROSTRAIN };
}

/**
 * Reads the gauge factor and zero frequency back from a calibration made by
 * {@link vwStrainCalibration}; {@link VW_STRAIN_DEFAULTS} when it is another formula.
 */
export function vwStrainInputs(calibration: CalibrationSpec): VwStrainInputs {
    const [c0, c1, c2] = calibration.type === "polynomial" ? calibration.coeffs : [];
    if (c1 !== 0 || !c2 || calibration.type !== "polynomial" || calibration.coeffs.length !== 3) return { ...VW_STRAIN_DEFAULTS };
    const zero = Math.sqrt(Math.max(0, -c0 / c2));
    return { factor: Number((c2 * 1000).toPrecision(10)), zeroHz: Number(zero.toPrecision(10)) };
}

/**
 * Changes a channel's sensor type and gives it that type's starting setup.
 *
 * - `voltage`, `frequency`: identity (raw volts or Hz).
 * - `strain` on a vibrating-wire device (`vwire`): {@link VW_STRAIN_DEFAULTS}.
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
 * @param vwire - The channel is a vibrating-wire gauge, whose raw unit is Hz.
 * @returns A new row; `row` is not modified.
 */
export function withSensorType(row: ChannelConfig, format: string, vwire = false): ChannelConfig {
    if (format === row.format) return row;
    const { unit: _stale, filters: _replaced, ...rest } = row;
    const unit = findSensorType(format)?.units[0];
    const raw = vwire ? "Hz" : RAW_UNIT;
    if (format === "voltage" || format === "frequency") return { ...rest, format, calibration: { type: "identity", unit: raw } };
    if (vwire && format === "strain") return { ...rest, format, calibration: vwStrainCalibration(VW_STRAIN_DEFAULTS)! };
    if (format === "geophone") {
        return { ...rest, format, calibration: geophoneCalibration(GEOPHONE_DEFAULTS)!, filters: { highpass_hz: 1 } };
    }
    if (unit) return { ...rest, format, calibration: { type: "linear", a: 1, b: 0, unit } };
    const kept: CalibrationSpec = row.calibration.type === "identity" ? { type: "linear", a: 1, b: 0, unit: raw } : row.calibration;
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
