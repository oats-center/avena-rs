/**
 * Device config documents as stored in KV bucket `avenabox` under
 * `<site>.<box>.<source>.config`, and the helpers that fill in missing fields.
 *
 * A device is a LabJack T7 or a Campbell CR6 with GRANITE VWIRE 305 modules
 * (vibrating-wire gauges). Both use one document shape; a vibrating-wire device has
 * `source_type` `vwire` and a `sensor_settings.vwire` block, and {@link normalizeLabJackConfig}
 * keeps the two together. Its channels are gauges `0..8·modules` (frequency, Hz) and
 * their thermistors `100 + gauge` (°C). {@link inputName} and {@link rawUnit} are the
 * only places that tell the kinds apart for display.
 *
 * See `docs/src/reference/kv-config.md` for the fields.
 */
import {
    normalizeCalibration,
    MICROSTRAIN,
    RAW_UNIT,
    resolveCalibrationUnit,
    type CalibrationSpec
} from "./calibration";
import {
    normalizeChannelFilters,
    normalizeFilterMap,
    type ChannelFilterMap,
    type ChannelFilterSettings
} from "./filter-settings";
import { GAINS, inputRange, maxScanRate, streamGain } from "./rate-limit";

/** `sensor_settings` of a LabJack config document. */
export interface SensorSettings {
    /** Scans per read, and so samples per published message on each channel. */
    scans_per_read: number;
    /** Scans per second, per channel. */
    scan_rate_hz: number;
    /** Analog inputs to stream (`AIN<n>`). */
    channels_enabled: number[];
    /**
     * Input gain: 1, 10, 100 or 1000 (see `rate-limit.ts`). An older value outside
     * that list is kept as read and treated as 1 until the config is saved.
     */
    gains: number;
    /**
     * Sensor type of each enabled channel (see {@link SENSOR_TYPES}), same order as
     * `channels_enabled`. Chosen in the setup screen; it decides which parameters the
     * screen shows, not how values are converted.
     */
    data_formats: string[];
    /**
     * Unit of each enabled channel after calibration, same order. A copy of the
     * calibration's `unit` kept for older readers; the calibration's `unit` wins.
     */
    measurement_units: string[];
    /** `false` stops streaming. This is a setting, not a live status. */
    labjack_on_off: boolean;
    /** Volts-to-units conversion and its unit per channel, keyed by channel number as a string. */
    calibrations?: Record<string, CalibrationSpec>;
    /**
     * Noise filters per channel, keyed by channel number as a string (see
     * `filter-settings.ts`). Applied only where data is read: live plots and exports.
     * Absent when no channel has a filter on.
     */
    filters?: ChannelFilterMap;
    /**
     * Display name per channel, keyed by channel number as a string, e.g.
     * `{ "0": "G1" }`. Absent when no channel has a name.
     */
    channel_names?: Record<string, string>;
    /** Present exactly on a vibrating-wire device. */
    vwire?: VwireSettings;
    /** Present exactly on an SDI-12 device. */
    sdi12?: Sdi12Settings;
}

/**
 * The bridge and sensors of an SDI-12 device (read by `rust-ljm/src/sdi12.rs`). Channel
 * `3 * s + k` is value `k` of sensor `sensors[s]`: for a METER TEROS 11/12 the raw water
 * content, the temperature (°C) and the bulk EC (µS/cm, TEROS 12 only).
 */
export interface Sdi12Settings {
    /** Serial device of the Arduino bridge, best a `/dev/serial/by-id/...` path. */
    port: string;
    /** SDI-12 address of each sensor, in channel order. */
    sensors: string[];
}

/** Channels per SDI-12 sensor. */
export const SDI12_VALUES = 3;
/** Name suffix of each value of an SDI-12 sensor. */
const SDI12_LABELS = ["raw", "temp", "EC"] as const;
/** Raw unit of each value of an SDI-12 sensor. */
const SDI12_UNITS = ["counts", "°C", "µS/cm"] as const;
/** Slowest and fastest SDI-12 readings, seconds apart. */
export const SDI12_INTERVAL_LIMITS_S: readonly [number, number] = Object.freeze([1, 86400]) as unknown as readonly [number, number];

/** Whether settings belong to an SDI-12 device. */
export function isSdi12(s: { sdi12?: unknown } | null | undefined): boolean {
    return !!s?.sdi12;
}

/** Channels of an SDI-12 device (3 per sensor); 0 otherwise. */
export function sdi12Count(s: { sdi12?: Sdi12Settings } | null | undefined): number {
    return (s?.sdi12?.sensors.length ?? 0) * SDI12_VALUES;
}

/** The CR6 of a vibrating-wire device and its VWIRE 305 modules. */
export interface VwireSettings {
    /** CR6 address, `host` or `host:port`. */
    logger: string;
    /** CPI address of each VWIRE 305, in channel order. */
    modules: number[];
    /** Sweep `[low, high]` in Hz per gauge channel; {@link SWEEP_LIMITS_HZ} when absent. */
    sweeps?: Record<string, [number, number]>;
}

/** Gauge inputs per VWIRE 305. */
export const GAUGES_PER_MODULE = 8;
/** Added to a gauge channel to get its thermistor channel. */
export const TEMPERATURE_OFFSET = 100;
/** Dynamic rates the CR6 program offers, Hz. */
export const VW_RATES = [1, 10, 20, 50, 100] as const;
/** Sweep range of the VWIRE 305, Hz; also the sweep of a gauge without one. */
export const SWEEP_LIMITS_HZ: readonly [number, number] = Object.freeze([290, 6000]) as unknown as readonly [number, number];

/** Whether settings belong to a vibrating-wire device. */
export function isVwire(s: { vwire?: unknown } | null | undefined): boolean {
    return !!s?.vwire;
}

/** Gauge channels of a vibrating-wire device (8 per module); 0 for a LabJack. */
export function gaugeCount(s: { vwire?: VwireSettings } | null | undefined): number {
    return (s?.vwire?.modules.length ?? 0) * GAUGES_PER_MODULE;
}

/**
 * Name of a device input: `AIN<n>` on a LabJack; on a vibrating-wire device `VW<n>` for
 * a gauge and `T<n>` for its thermistor, counted from 1 like the module's inputs.
 */
export function inputName(s: { vwire?: unknown; sdi12?: Sdi12Settings } | null | undefined, channel: number): string {
    if (s?.sdi12) {
        const sensor = s.sdi12.sensors[Math.floor(channel / SDI12_VALUES)] ?? "?";
        return `S${sensor} ${SDI12_LABELS[channel % SDI12_VALUES]}`;
    }
    if (!isVwire(s)) return `AIN${channel}`;
    return channel >= TEMPERATURE_OFFSET ? `T${channel - TEMPERATURE_OFFSET + 1}` : `VW${channel + 1}`;
}

/** Unit of an input's raw values: `V` on a LabJack, `Hz` for a gauge, `°C` for a thermistor. */
export function rawUnit(s: { vwire?: unknown; sdi12?: unknown } | null | undefined, channel: number): string {
    if (isSdi12(s)) return SDI12_UNITS[channel % SDI12_VALUES];
    if (!isVwire(s)) return RAW_UNIT;
    return channel >= TEMPERATURE_OFFSET ? "°C" : "Hz";
}

/** What a device's inputs are, for its summary line: the LabJack's input range, or the VWIRE 305 count. */
export function inputSummary(s: Pick<SensorSettings, "gains" | "vwire" | "sdi12">): string {
    if (s.sdi12) return `${s.sdi12.sensors.length} × SDI-12`;
    return s.vwire ? `${s.vwire.modules.length} × VWIRE 305` : inputRange(s.gains);
}

/** Sensor type of an input with no calibration: `voltage`, `frequency` or `temperature`. */
function rawFormat(s: { vwire?: unknown; sdi12?: unknown } | null | undefined, channel: number): string {
    if (isSdi12(s)) return "custom";
    if (!isVwire(s)) return "voltage";
    return channel >= TEMPERATURE_OFFSET ? "temperature" : "frequency";
}

/** Sweep of a gauge channel, Hz. */
export function sweepOf(v: VwireSettings, channel: number): [number, number] {
    return v.sweeps?.[String(channel)] ?? [SWEEP_LIMITS_HZ[0], SWEEP_LIMITS_HZ[1]];
}

/** Cleans an `sdi12` block: a string port and the sensor addresses as trimmed strings. */
function normalizeSdi12(raw: any): Sdi12Settings {
    const sensors = Array.isArray(raw?.sensors) ? raw.sensors.map((a: unknown) => String(a).trim()).filter(Boolean) : [];
    return { port: typeof raw?.port === "string" ? raw.port : "", sensors };
}

/**
 * Cleans a `vwire` block: a string logger, integer module addresses, and only sweeps
 * that are two finite numbers under a channel-number key.
 */
function normalizeVwire(raw: any): VwireSettings {
    const modules = (Array.isArray(raw?.modules) ? raw.modules : [20]).map(Number).filter(Number.isInteger);
    const sweeps: Record<string, [number, number]> = {};
    for (const [key, value] of Object.entries(raw?.sweeps ?? {})) {
        const pair = Array.isArray(value) ? value.map(Number) : [];
        if (/^\d+$/.test(key) && pair.length === 2 && pair.every(Number.isFinite)) sweeps[String(Number(key))] = [pair[0], pair[1]];
    }
    return { logger: typeof raw?.logger === "string" ? raw.logger.trim() : "", modules, ...(Object.keys(sweeps).length > 0 && { sweeps }) };
}

/** One device config document. */
export interface LabJackConfig {
    /** Display name; must be unique (case-insensitive). */
    labjack_name: string;
    /** Asset number, > 0; must be unique. Used in the archive path. */
    asset_number: number;
    /**
     * Number of inputs offered as channel toggles, 1 to 16; every enabled channel is
     * below it. Not used by the streamer.
     */
    max_channels: number;
    /** Site name, first subject token. */
    site_id?: string;
    /** Edge node name, second subject token. */
    box_id?: string;
    /** Kind of source, normally `labjack`. */
    source_type?: string;
    /** Name of this LabJack in subjects, third token. */
    source_id?: string;
    /** Subject root, normally `avenars`. Labeled "NATS Root" in the edit form. */
    nats_subject: string;
    /** JetStream stream for live samples, normally `labjacks`. */
    nats_stream: string;
    /** Archive file window, seconds. */
    rotate_secs: number;
    /** What to record. */
    sensor_settings: SensorSettings;
}

/**
 * Fallback values used by {@link normalizeSensorSettings} for missing or invalid fields.
 */
export const DEFAULT_SENSOR_SETTINGS: Readonly<SensorSettings> = Object.freeze({
    scans_per_read: 200,
    scan_rate_hz: 1000,
    channels_enabled: [],
    gains: 1,
    data_formats: [],
    measurement_units: [],
    labjack_on_off: false,
    calibrations: {}
});

/**
 * Builds a complete sensor settings object from a raw `sensor_settings` value.
 *
 * Reads the older field names `scan_rate` (for `scans_per_read`) and `sampling_rate`
 * (for `scan_rate_hz`) when the new ones are absent. Missing or non-finite numbers take
 * the values in {@link DEFAULT_SENSOR_SETTINGS}. The per-channel fields are read with
 * {@link channelsOf} and written back with {@link withChannels}, so the result follows
 * the rules given there whatever the input looked like. `filters` is cleaned with
 * `normalizeFilterMap`, and `channel_names` keeps its non-blank strings under
 * channel-number keys.
 *
 * @param rawSensor - Parsed `sensor_settings` from KV or from the edit modal. May be
 *   `undefined` or partial.
 * @returns A new settings object with every field set; `rawSensor` is not modified.
 */
export function normalizeSensorSettings(rawSensor: any): SensorSettings {
    const number = (value: unknown, fallback: number) => {
        const parsed = Number(value ?? fallback);
        return Number.isFinite(parsed) ? parsed : fallback;
    };
    const list = (value: unknown) => (Array.isArray(value) ? value : []);
    const base: SensorSettings = {
        scans_per_read: number(rawSensor?.scans_per_read ?? rawSensor?.scan_rate, DEFAULT_SENSOR_SETTINGS.scans_per_read),
        scan_rate_hz: number(rawSensor?.scan_rate_hz ?? rawSensor?.sampling_rate, DEFAULT_SENSOR_SETTINGS.scan_rate_hz),
        channels_enabled: list(rawSensor?.channels_enabled),
        gains: number(rawSensor?.gains, DEFAULT_SENSOR_SETTINGS.gains),
        data_formats: list(rawSensor?.data_formats),
        measurement_units: list(rawSensor?.measurement_units),
        labjack_on_off: Boolean(rawSensor?.labjack_on_off),
        calibrations:
            rawSensor?.calibrations && typeof rawSensor.calibrations === "object" ? rawSensor.calibrations : {},
        filters: normalizeFilterMap(rawSensor?.filters),
        channel_names: normalizeNames(rawSensor?.channel_names),
        ...(rawSensor?.vwire && { vwire: normalizeVwire(rawSensor.vwire) }),
        ...(rawSensor?.sdi12 && { sdi12: normalizeSdi12(rawSensor.sdi12) })
    };
    return withChannels(base, channelsOf(base));
}

/**
 * Fills in defaults for a config read from KV, and cleans a config from the edit modal
 * before it is written to KV.
 *
 * Defaults: `labjack_name` `"unknown"`, `asset_number` 0, `max_channels` 8, empty
 * `site_id` and `box_id`, `source_type` `"labjack"`, `source_id` falls back to
 * `labjack_name`, `nats_subject` `"avenars"`, `nats_stream` `"labjacks"`, `rotate_secs`
 * 60. Numeric fields are converted with `Number()`, the sensor settings go through
 * {@link normalizeSensorSettings}, and only the fields listed in {@link LabJackConfig}
 * are kept.
 *
 * A config is a vibrating-wire one when `source_type` is `vwire` or it has a `vwire`
 * block; it then gets both (a missing block starts as module 20 with no logger), and
 * its `max_channels` is its gauge count. Any other config loses a stray `vwire` block.
 *
 * `max_channels` is raised to cover the highest enabled channel: the streamer records
 * every enabled channel whatever `max_channels` says, so a stored channel is never
 * dropped or hidden from the form. (The form itself refuses to save a `max_channels`
 * below an enabled channel, see {@link validateConfig}.)
 *
 * @param raw - Parsed JSON value of a `*.*.*.config` key, or a config from the modal.
 * @returns The normalized config, or `null` when `raw` is not an object.
 */
export function normalizeLabJackConfig(raw: any): LabJackConfig | null {
    if (!raw || typeof raw !== "object") return null;

    const { vwire: rawVwire, sdi12: rawSdi12, ...rawSensor } = raw.sensor_settings ?? {};
    const vwire = raw.source_type === "vwire" || !!rawVwire;
    const sdi12 = !vwire && (raw.source_type === "sdi12" || !!rawSdi12);
    const sensor_settings = normalizeSensorSettings(
        vwire ? { ...rawSensor, vwire: rawVwire ?? {} } : sdi12 ? { ...rawSensor, sdi12: rawSdi12 ?? {} } : rawSensor
    );
    return {
        labjack_name: raw.labjack_name ?? "unknown",
        asset_number: Number(raw.asset_number ?? 0),
        max_channels: vwire
            ? gaugeCount(sensor_settings)
            : sdi12
            ? sdi12Count(sensor_settings)
            : Math.max(Number(raw.max_channels ?? 8), ...sensor_settings.channels_enabled.map((ch) => ch + 1)),
        site_id: raw.site_id ?? "",
        box_id: raw.box_id ?? "",
        source_type: vwire ? "vwire" : sdi12 ? "sdi12" : raw.source_type ?? "labjack",
        source_id: raw.source_id ?? raw.labjack_name ?? "",
        nats_subject: raw.nats_subject ?? "avenars",
        nats_stream: raw.nats_stream ?? "labjacks",
        rotate_secs: Number(raw.rotate_secs ?? 60),
        sensor_settings
    };
}

/**
 * Starter config for a new LabJack: site `i69`, subject `avenars`, 1000 Hz, 200 scans
 * per read and channels 0 to 2 as raw volts. Name, box, source and asset number are
 * left for the user to fill in.
 *
 * @returns A new config object on every call.
 */
export function newLabJackConfig(): LabJackConfig {
    return normalizeLabJackConfig({
        labjack_name: "",
        site_id: "i69",
        sensor_settings: { channels_enabled: [0, 1, 2] }
    })!;
}

/**
 * Starter config for a new vibrating-wire device: site `i65`, one VWIRE 305 at CPI
 * address 20, 100 Hz, gauges 1 to 8 as raw frequency, stream `vwire`. Name, box, logger address and
 * asset number are left for the user to fill in.
 */
export function newVwireConfig(): LabJackConfig {
    return normalizeLabJackConfig({
        labjack_name: "",
        site_id: "i65",
        source_type: "vwire",
        nats_stream: "vwire",
        sensor_settings: { scan_rate_hz: 100, scans_per_read: 1, channels_enabled: [0, 1, 2, 3, 4, 5, 6, 7], vwire: { logger: "", modules: [20] } }
    })!;
}

/**
 * Cleans a `channel_names` map.
 *
 * @param raw - Stored value, possibly missing or malformed.
 * @returns A new map of the trimmed, non-blank string names whose key is a channel
 *   number; empty when there is none.
 */
function normalizeNames(raw: unknown): Record<string, string> {
    const names: Record<string, string> = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return names;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (/^\d+$/.test(key) && typeof value === "string" && value.trim() !== "") {
            names[String(Number(key))] = value.trim();
        }
    }
    return names;
}

/** A kind of sensor offered for a channel, stored in `data_formats`. */
export interface SensorType {
    /** Value stored in `data_formats`. */
    format: string;
    /** Name shown in the config form. */
    label: string;
    /**
     * Units a channel of this type is calibrated to; the first is what the setup
     * screen's preset produces. Empty for `custom`, whose unit is typed.
     */
    units: string[];
}

/**
 * Sensor types offered in the setup screen. `voltage` is the raw reading (identity
 * calibration); the others convert it (see `sensor-presets.ts`). A stored type that is
 * not listed here (older configs have `temperature`, `current` and `resistance`) is
 * kept and edited like `custom`.
 */
export const SENSOR_TYPES: readonly SensorType[] = Object.freeze([
    { format: "voltage", label: "Voltage", units: ["V"] },
    { format: "geophone", label: "Geophone", units: ["mm/s"] },
    { format: "strain", label: "Strain gauge", units: ["µε", "mV/V"] },
    { format: "pressure", label: "Earth pressure cell", units: ["kPa", "Pa", "bar", "PSI"] },
    { format: "moisture", label: "Soil moisture", units: ["% VWC"] },
    { format: "custom", label: "Custom", units: [] }
]);

/**
 * Sensor types of a vibrating-wire gauge. `frequency` is the raw reading; `strain` is
 * `G·(f² − f0²)/1000` (see `sensor-presets.ts`). Thermistors are always `temperature`.
 */
export const VW_SENSOR_TYPES: readonly SensorType[] = Object.freeze([
    { format: "frequency", label: "Frequency", units: ["Hz"] },
    { format: "strain", label: "Strain gauge", units: [MICROSTRAIN] },
    { format: "custom", label: "Custom", units: [] }
]);

/** Sensor types offered for a device's channels. */
export function sensorTypes(s: { vwire?: unknown } | null | undefined): readonly SensorType[] {
    return isVwire(s) ? VW_SENSOR_TYPES : SENSOR_TYPES;
}

/**
 * Looks up a sensor type by its `data_formats` value.
 *
 * @param format - Stored `data_formats` entry.
 * @returns The type, or `undefined` for a value not in {@link SENSOR_TYPES}.
 */
export function findSensorType(format: string | undefined): SensorType | undefined {
    return [...SENSOR_TYPES, ...VW_SENSOR_TYPES].find((type) => type.format === format);
}

/** Name of a sensor type for display; a format not listed is shown capitalized. */
export function sensorLabel(format: string): string {
    return findSensorType(format)?.label ?? format.charAt(0).toUpperCase() + format.slice(1);
}

/**
 * Picks the sensor type of a calibrated channel.
 *
 * The stored type is kept, whatever the unit. Only `voltage` (or nothing), which cannot
 * describe a calibrated channel, is replaced: by the first type that offers `unit`,
 * else by `custom`. This is how configs written before the type was chosen explicitly
 * get one.
 *
 * @param format - Current `data_formats` entry.
 * @param unit - Unit of the channel's calibration; `""` when it has none.
 * @returns The sensor type format to store.
 */
export function sensorFormatForUnit(format: string | undefined, unit: string): string {
    if (format && format !== "voltage" && format !== "frequency") return format;
    return SENSOR_TYPES.find((type) => type.format !== "voltage" && type.units.includes(unit))?.format ?? "custom";
}

/** Everything configured for one enabled channel, from {@link channelsOf}. */
export interface ChannelConfig {
    /** Analog input number (`AIN<n>`). */
    channel: number;
    /** Sensor type, the channel's `data_formats` entry (see {@link SENSOR_TYPES}). */
    format: string;
    /** Volts-to-units conversion. Its `unit` is where the channel's unit lives. */
    calibration: CalibrationSpec;
    /**
     * Unit of the calibrated values as {@link channelsOf} resolved it; `undefined` for a
     * calibrated channel of an older config whose unit was never set. To change the
     * unit, set `calibration.unit`; {@link withChannels} reads this field only when the
     * calibration has none.
     */
    unit?: string;
    /** Noise filters that are on; absent when none is. */
    filters?: ChannelFilterSettings;
    /** Display name from `channel_names`; absent when the channel has none. */
    name?: string;
}

/** The per-channel fields of `sensor_settings`; only `channels_enabled` is required. */
export type ChannelFields = Pick<SensorSettings, "channels_enabled"> &
    Partial<Pick<SensorSettings, "data_formats" | "measurement_units" | "calibrations" | "filters" | "channel_names" | "vwire">>;

/**
 * Reads the per-channel fields of `sensor_settings` as one row per enabled channel.
 *
 * Tolerates stored data that breaks the rules of {@link withChannels}: rows come out
 * sorted by channel, a channel listed twice keeps its first entry, entries that are not
 * non-negative integers are skipped, a missing sensor type is `voltage` and a missing
 * calibration is identity. Each calibration is normalized and given its unit from
 * `resolveCalibrationUnit` (`V` for identity, else its own unit, else a non-`V`
 * `measurement_units` entry from an older config), so `row.unit` and
 * `row.calibration.unit` agree. Calibrations, filters and names of channels that are
 * not enabled are not returned.
 *
 * @param s - Sensor settings, or just their per-channel fields.
 * @returns New rows; nothing in `s` is shared or modified.
 */
export function channelsOf(s: ChannelFields): ChannelConfig[] {
    const rows = new Map<number, ChannelConfig>();
    s.channels_enabled.forEach((entry, index) => {
        const channel = Number(entry);
        if (!Number.isInteger(channel) || channel < 0 || rows.has(channel)) return;
        const calibration = normalizeCalibration(s.calibrations?.[String(channel)]);
        const unit = resolveCalibrationUnit(calibration, s.measurement_units?.[index], rawUnit(s, channel));
        const filters = normalizeChannelFilters(s.filters?.[String(channel)]);
        const name = normalizeNames(s.channel_names)[String(channel)];
        rows.set(channel, {
            channel,
            format: s.data_formats?.[index] || rawFormat(s, channel),
            calibration: unit === undefined ? calibration : { ...calibration, unit },
            ...(unit !== undefined && { unit }),
            ...(filters && { filters }),
            ...(name && { name })
        });
    });
    return [...rows.values()].sort((a, b) => a.channel - b.channel);
}

/**
 * Writes channel rows into sensor settings. This is the only writer of
 * `channels_enabled`, `data_formats`, `measurement_units`, `calibrations`, `filters` and
 * `channel_names`, and it keeps these rules:
 *
 * - `channels_enabled` is sorted and has no duplicates (the first row of a channel
 *   wins); `data_formats` and `measurement_units` have exactly one entry per enabled
 *   channel, in the same order.
 * - The unit lives in the calibration. It is `V` for identity, else `calibration.unit`,
 *   else `row.unit`; the result is stored in `calibrations[ch].unit` and copied to
 *   `measurement_units` for older readers. A calibrated channel with no unit at all
 *   keeps its calibration without `unit` and gets `V` in `measurement_units`;
 *   {@link channelsMissingUnit} reports it and the form does not save it.
 * - The sensor type is stored as given. Only a calibrated channel still typed
 *   `voltage` gets a type from its unit (see {@link sensorFormatForUnit}).
 * - Every enabled channel has a calibration entry (identity when none was given). An
 *   `id` from an older config is kept.
 * - Calibrations, filters and names of channels that are NOT in `rows` are kept as
 *   they are in `s`. A disabled channel so keeps its setup, and enabling it again brings the
 *   setup back (see {@link toggleChannel}). The streamer and the plots only look up
 *   enabled channels, so the extra entries are inert.
 * - `filters` holds only channels with a filter on, and is absent when there is none,
 *   so a config without filters keeps its shape. The same holds for `channel_names`
 *   and channels with a name.
 *
 * @param s - Sensor settings to take every other field from.
 * @param rows - Channels to enable, in any order.
 * @returns New settings; `s` and `rows` are not modified.
 */
export function withChannels(s: SensorSettings, rows: ChannelConfig[]): SensorSettings {
    const byChannel = new Map<number, ChannelConfig>();
    for (const row of rows) if (!byChannel.has(row.channel)) byChannel.set(row.channel, row);
    const sorted = [...byChannel.values()].sort((a, b) => a.channel - b.channel);

    const calibrations = { ...s.calibrations };
    const allFilters = { ...s.filters };
    const names = normalizeNames(s.channel_names);
    const data_formats: string[] = [];
    const measurement_units: string[] = [];
    for (const row of sorted) {
        const key = String(row.channel);
        const raw = rawUnit(s, row.channel);
        const calibration = normalizeCalibration(row.calibration);
        const unit = resolveCalibrationUnit(calibration, row.unit, raw);
        calibrations[key] = unit === undefined ? calibration : { ...calibration, unit };
        const format = row.channel >= TEMPERATURE_OFFSET && isVwire(s) ? "temperature" : row.format || rawFormat(s, row.channel);
        data_formats.push(calibration.type === "identity" ? format : sensorFormatForUnit(format, unit ?? ""));
        measurement_units.push(unit ?? raw);
        const filters = normalizeChannelFilters(row.filters);
        if (filters) allFilters[key] = filters;
        else delete allFilters[key];
        const name = row.name?.trim();
        if (name) names[key] = name;
        else delete names[key];
    }

    const { filters: _replaced, channel_names: _renamed, ...rest } = s;
    return {
        ...rest,
        channels_enabled: sorted.map((row) => row.channel),
        data_formats,
        measurement_units,
        calibrations,
        ...(Object.keys(allFilters).length > 0 && { filters: allFilters }),
        ...(Object.keys(names).length > 0 && { channel_names: names })
    };
}

/**
 * Enables a channel that is off, or disables one that is on.
 *
 * A newly enabled channel starts as raw volts (`voltage`, identity, `V`), unless
 * `stored` still holds a calibration, filters or a name from when the channel was last
 * enabled (see {@link withChannels}); those are restored. The sensor type is not stored
 * for disabled channels; `withChannels` picks it again from the calibration's unit.
 *
 * @param rows - Enabled channels.
 * @param channel - Channel to switch.
 * @param stored - Settings the rows came from, to restore a disabled channel's setup.
 * @returns New rows, to pass to {@link withChannels}.
 */
export function toggleChannel(rows: ChannelConfig[], channel: number, stored?: ChannelFields): ChannelConfig[] {
    if (rows.some((row) => row.channel === channel)) return rows.filter((row) => row.channel !== channel);
    return [...rows, ...channelsOf({ ...stored, channels_enabled: [channel], data_formats: [], measurement_units: [] })];
}

/**
 * Lists enabled channels that have a calibration but no unit for it.
 *
 * @param sensor - Sensor settings.
 * @returns Channel numbers, ascending.
 */
export function channelsMissingUnit(sensor: ChannelFields): number[] {
    return channelsOf(sensor)
        .filter((row) => row.unit === undefined)
        .map((row) => row.channel);
}

/**
 * Finds a name or asset number that another LabJack already uses.
 *
 * Names are compared trimmed and without case. A blank name or an asset number that is
 * not above 0 is never a duplicate.
 *
 * @param c - Config being added or edited.
 * @param others - Every OTHER config: when editing, leave out the one being edited.
 * @returns Messages keyed by `labjack_name` and `asset_number`; empty when both are free.
 */
export function duplicateErrors(c: LabJackConfig, others: Iterable<LabJackConfig>): Record<string, string> {
    const errors: Record<string, string> = {};
    const name = (c.labjack_name ?? "").trim().toLowerCase();
    for (const other of others) {
        if (name && (other.labjack_name ?? "").trim().toLowerCase() === name) {
            errors.labjack_name = "LabJack name already exists";
        }
        if (c.asset_number > 0 && Number(other.asset_number) === Number(c.asset_number)) {
            errors.asset_number = "Asset number already exists";
        }
    }
    return errors;
}

/**
 * Checks a config from the edit form.
 *
 * Requires a name and an asset number not used by another LabJack, whether adding or
 * editing (see {@link duplicateErrors}); asset number, rotate interval, scans per read,
 * and scan rate above 0; a gain of 1, 10, 100 or 1000 that can stream the enabled
 * channels, and a scan rate the T7 reaches at that gain and channel count (see
 * `maxScanRate`); max channels from 1 to 16 and above every enabled channel; non-empty NATS root and stream; at least one enabled channel; and a unit for
 * every calibrated channel. Site, box and source are not checked.
 *
 * @param c - Config to check.
 * @param others - Every OTHER config: when editing, leave out the one being edited.
 * @returns Messages keyed by field name (`labjack_name`, `gains`, `calibration_units`,
 *   ...); empty when the config is valid.
 */
export function validateConfig(c: LabJackConfig, others: Iterable<LabJackConfig>): Record<string, string> {
    const errors = duplicateErrors(c, others);
    const s = c.sensor_settings;
    /** Records `message` for `field` unless `ok`; the first message of a field wins. */
    const need = (field: string, ok: boolean, message: string) => {
        if (!ok) errors[field] ??= message;
    };
    if (s.vwire) return validateVwire(c, s.vwire, errors, need);
    if (s.sdi12) return validateSdi12(c, s.sdi12, errors, need);
    const beyond = s.channels_enabled.filter((ch) => ch >= c.max_channels);
    const missingUnit = channelsMissingUnit(s);
    const count = s.channels_enabled.length;
    const maxRate = maxScanRate(s.gains, count);

    need("labjack_name", (c.labjack_name ?? "").trim() !== "", "LabJack name is required");
    need("asset_number", c.asset_number > 0, "Asset number must be greater than 0");
    need("max_channels", c.max_channels >= 1 && c.max_channels <= 16, "Max channels must be between 1 and 16");
    need("max_channels", beyond.length === 0, `Channel ${beyond.join(", ")} is enabled, so max channels must be above it`);
    need("rotate_secs", c.rotate_secs > 0, "Rotate seconds must be greater than 0");
    need("nats_subject", (c.nats_subject ?? "").trim() !== "", "NATS subject is required");
    need("nats_stream", (c.nats_stream ?? "").trim() !== "", "NATS stream is required");
    need("scans_per_read", s.scans_per_read > 0, "Scans per read must be greater than 0");
    need("scan_rate_hz", s.scan_rate_hz > 0, "Scan rate must be greater than 0");
    need("scan_rate_hz", maxRate === null || s.scan_rate_hz <= maxRate, `Max ${maxRate} Hz at gain ${streamGain(s.gains)}, ${count} ch`);
    need("gains", (GAINS as readonly number[]).includes(s.gains), "Gain must be 1, 10, 100 or 1000");
    need("gains", maxRate !== null, "Gain 1000 supports one channel");
    need("channels_enabled", s.channels_enabled.length > 0, "At least one channel must be enabled");
    need("calibration_units", missingUnit.length === 0, `Choose the unit of the calibration on channel ${missingUnit.join(", ")}.`);
    return errors;
}

/**
 * The SDI-12 part of {@link validateConfig}: what `rust-ljm/src/sdi12.rs` needs. A bridge
 * port; one to ten sensors, each a single letter or digit and none twice; one reading
 * every {@link SDI12_INTERVAL_LIMITS_S} seconds; every enabled channel a value of a
 * listed sensor; and the common identity fields.
 */
function validateSdi12(
    c: LabJackConfig,
    v: Sdi12Settings,
    errors: Record<string, string>,
    need: (field: string, ok: boolean, message: string) => void
): Record<string, string> {
    const s = c.sensor_settings;
    const interval = 1 / s.scan_rate_hz;
    const outside = s.channels_enabled.filter((ch) => ch >= sdi12Count(s));
    need("labjack_name", (c.labjack_name ?? "").trim() !== "", "Name is required");
    need("asset_number", c.asset_number > 0, "Asset number must be greater than 0");
    need("rotate_secs", c.rotate_secs > 0, "Rotate seconds must be greater than 0");
    need("nats_subject", (c.nats_subject ?? "").trim() !== "", "NATS subject is required");
    need("nats_stream", (c.nats_stream ?? "").trim() !== "", "NATS stream is required");
    need("port", v.port.trim() !== "", "Serial port is required");
    need("sensors", v.sensors.length > 0 && v.sensors.length <= 10, "List one to ten sensor addresses");
    need("sensors", v.sensors.every((a) => /^[0-9a-zA-Z]$/.test(a)), "Sensor addresses are one letter or digit");
    need("sensors", new Set(v.sensors).size === v.sensors.length, "A sensor address is listed twice");
    need(
        "scan_rate_hz",
        s.scan_rate_hz > 0 && interval >= SDI12_INTERVAL_LIMITS_S[0] && interval <= SDI12_INTERVAL_LIMITS_S[1],
        `Read every ${SDI12_INTERVAL_LIMITS_S[0]} to ${SDI12_INTERVAL_LIMITS_S[1]} s`
    );
    need("channels_enabled", s.channels_enabled.length > 0, "At least one channel must be enabled");
    need("channels_enabled", outside.length === 0, `Channel ${outside.join(", ")} has no sensor`);
    const missingUnit = channelsMissingUnit(s);
    need("calibration_units", missingUnit.length === 0, `Choose the unit of the calibration on ${missingUnit.map((ch) => inputName(s, ch)).join(", ")}.`);
    return errors;
}

/**
 * The vibrating-wire part of {@link validateConfig}: what the CR6 program needs (see
 * `rust-ljm/src/crbasic.rs`). A logger address; module addresses from 1 to 125, at
 * least one and none twice; a rate from {@link VW_RATES}; every enabled channel a gauge
 * or thermistor of the modules; every sweep inside {@link SWEEP_LIMITS_HZ} with low
 * below high; and the common identity fields.
 */
function validateVwire(
    c: LabJackConfig,
    v: VwireSettings,
    errors: Record<string, string>,
    need: (field: string, ok: boolean, message: string) => void
): Record<string, string> {
    const s = c.sensor_settings;
    const gauges = gaugeCount(s);
    const outside = s.channels_enabled.filter((ch) => (ch >= TEMPERATURE_OFFSET ? ch - TEMPERATURE_OFFSET : ch) >= gauges);
    const badSweeps = Object.entries(v.sweeps ?? {})
        .filter(([, [low, high]]) => !(SWEEP_LIMITS_HZ[0] <= low && low < high && high <= SWEEP_LIMITS_HZ[1]))
        .map(([ch]) => inputName(s, Number(ch)));
    need("labjack_name", (c.labjack_name ?? "").trim() !== "", "Name is required");
    need("asset_number", c.asset_number > 0, "Asset number must be greater than 0");
    need("rotate_secs", c.rotate_secs > 0, "Rotate seconds must be greater than 0");
    need("nats_subject", (c.nats_subject ?? "").trim() !== "", "NATS subject is required");
    need("nats_stream", (c.nats_stream ?? "").trim() !== "", "NATS stream is required");
    need("logger", v.logger.trim() !== "", "Logger address is required");
    need("modules", v.modules.length > 0, "At least one module is required");
    need("modules", v.modules.every((a) => Number.isInteger(a) && a >= 1 && a <= 125), "Module addresses are 1 to 125");
    need("modules", new Set(v.modules).size === v.modules.length, "A module address is listed twice");
    need("scan_rate_hz", (VW_RATES as readonly number[]).includes(s.scan_rate_hz), `Rate must be ${VW_RATES.join(", ")} Hz`);
    need("channels_enabled", s.channels_enabled.length > 0, "At least one channel must be enabled");
    need("channels_enabled", outside.length === 0, `${outside.map((ch) => inputName(s, ch)).join(", ")} is beyond the modules`);
    need("sweeps", badSweeps.length === 0, `Sweep of ${badSweeps.join(", ")} must be within ${SWEEP_LIMITS_HZ[0]}–${SWEEP_LIMITS_HZ[1]} Hz, low below high`);
    const missingUnit = channelsMissingUnit(s);
    need("calibration_units", missingUnit.length === 0, `Choose the unit of the calibration on ${missingUnit.map((ch) => inputName(s, ch)).join(", ")}.`);
    return errors;
}
