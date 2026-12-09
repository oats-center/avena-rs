import { describe, expect, it } from 'vitest';
import { applyCalibration } from './calibration';
import { channelsOf, normalizeSensorSettings, withChannels, type ChannelConfig } from './labjack-config';
import {
    copyToSameType,
    GEOPHONE_DEFAULTS,
    geophoneCalibration,
    geophoneInputs,
    VW_STRAIN_DEFAULTS,
    vwStrainCalibration,
    vwStrainInputs,
    withSensorType
} from './sensor-presets';

/** A raw-volts channel. */
const volts = (channel: number, extra: Partial<ChannelConfig> = {}): ChannelConfig => ({
    channel,
    format: 'voltage',
    calibration: { type: 'identity', unit: 'V' },
    unit: 'V',
    ...extra
});

describe('geophone', () => {
    it('converts volts to mm/s with 1000 / sensitivity and stores f0 and damping', () => {
        const spec = geophoneCalibration(GEOPHONE_DEFAULTS)!;
        expect(spec).toEqual({ type: 'linear', a: 1000 / 28.4, b: 0, unit: 'mm/s', f0: 10, damping: 0.7 });
        // 28.4 V/(m/s): 0.284 V is 10 mm/s.
        expect(applyCalibration(spec, 0.284)).toBeCloseTo(10, 12);
        expect(geophoneCalibration({ sensitivity: 20, f0: 4.5, damping: 0.56 })).toEqual({
            type: 'linear', a: 50, b: 0, unit: 'mm/s', f0: 4.5, damping: 0.56
        });
    });

    it('refuses a zero or non-finite parameter', () => {
        expect(geophoneCalibration({ ...GEOPHONE_DEFAULTS, sensitivity: 0 })).toBeNull();
        expect(geophoneCalibration({ ...GEOPHONE_DEFAULTS, f0: NaN })).toBeNull();
    });

    it('reads its parameters back from the calibration', () => {
        expect(geophoneInputs(geophoneCalibration(GEOPHONE_DEFAULTS)!)).toEqual(GEOPHONE_DEFAULTS);
        expect(geophoneInputs({ type: 'linear', a: 50, b: 0, unit: 'mm/s' })).toEqual({ sensitivity: 20, f0: 10, damping: 0.7 });
        expect(geophoneInputs({ type: 'identity' })).toEqual(GEOPHONE_DEFAULTS);
    });
});

describe('withSensorType', () => {
    it('gives a geophone its calibration and only a 1 Hz high-pass, keeping the name', () => {
        const row = withSensorType(volts(0, { name: 'G1', filters: { despike: true } }), 'geophone');
        expect(row).toEqual({
            channel: 0,
            name: 'G1',
            format: 'geophone',
            calibration: { type: 'linear', a: 1000 / 28.4, b: 0, unit: 'mm/s', f0: 10, damping: 0.7 },
            filters: { highpass_hz: 1 }
        });
    });

    it('starts strain, pressure and moisture at 1·x + 0 in their unit, and voltage at identity', () => {
        expect(withSensorType(volts(0), 'strain').calibration).toEqual({ type: 'linear', a: 1, b: 0, unit: 'µε' });
        expect(withSensorType(volts(0), 'pressure').calibration).toEqual({ type: 'linear', a: 1, b: 0, unit: 'kPa' });
        expect(withSensorType(volts(0), 'moisture').calibration).toEqual({ type: 'linear', a: 1, b: 0, unit: '% VWC' });
        const back = withSensorType(withSensorType(volts(0), 'pressure'), 'voltage');
        expect(back.calibration).toEqual({ type: 'identity', unit: 'V' });
    });

    it('drops the geophone high-pass when switching back to voltage or custom', () => {
        const geo = withSensorType(volts(0), 'geophone');
        expect(withSensorType(geo, 'voltage').filters).toBeUndefined();
        expect(withSensorType(geo, 'custom').filters).toBeUndefined();
        expect(withSensorType(geo, 'strain').filters).toBeUndefined();
    });

    it('keeps hand-set filters when the same type is chosen again', () => {
        const geo = { ...withSensorType(volts(0), 'geophone'), filters: { highpass_hz: 4, despike: true } };
        expect(withSensorType(geo, 'geophone')).toBe(geo);
        const v = volts(1, { filters: { lowpass_hz: 50 } });
        expect(withSensorType(v, 'voltage')).toBe(v);
    });

    it('keeps the calibration when switching to custom', () => {
        const pressure: ChannelConfig = { channel: 7, format: 'pressure', calibration: { type: 'linear', a: 70.1, b: -8.1, unit: 'kPa' }, unit: 'kPa' };
        expect(withSensorType(pressure, 'custom').calibration).toEqual({ type: 'linear', a: 70.1, b: -8.1, unit: 'kPa' });
        expect(withSensorType(volts(0), 'custom').calibration).toEqual({ type: 'linear', a: 1, b: 0, unit: 'V' });
        expect(withSensorType(pressure, 'pressure')).toBe(pressure);
    });

    it('round-trips through the stored config with its type, unit and parameters', () => {
        const base = normalizeSensorSettings({ channels_enabled: [0, 7] });
        const rows = channelsOf(base).map((row) => withSensorType(row, row.channel === 0 ? 'geophone' : 'pressure'));
        const saved = JSON.parse(JSON.stringify(withChannels(base, rows)));
        expect(saved.data_formats).toEqual(['geophone', 'pressure']);
        expect(saved.measurement_units).toEqual(['mm/s', 'kPa']);
        expect(saved.filters).toEqual({ '0': { highpass_hz: 1 } });
        const again = normalizeSensorSettings(saved);
        expect(JSON.parse(JSON.stringify(again))).toEqual(saved);
        expect(geophoneInputs(channelsOf(again)[0].calibration)).toEqual(GEOPHONE_DEFAULTS);
    });
});

describe('copyToSameType', () => {
    it('copies calibration and filters to the channels of the same type only', () => {
        const g1 = { ...withSensorType(volts(0, { name: 'G1' }), 'geophone'), calibration: geophoneCalibration({ sensitivity: 20, f0: 4.5, damping: 0.6 })! };
        const g2 = withSensorType(volts(1, { name: 'G2', filters: { lowpass_hz: 100 } }), 'geophone');
        const strain = withSensorType(volts(6), 'strain');
        const [a, b, c] = copyToSameType([g1, g2, strain], g1);
        expect(a).toBe(g1);
        expect(b).toEqual({ ...g2, calibration: g1.calibration, filters: { highpass_hz: 1 } });
        expect(b.name).toBe('G2');
        expect(c).toBe(strain);
    });

    it('clears the filters of the others when the source has none', () => {
        const [, b] = copyToSameType([volts(0), volts(1, { filters: { despike: true } })], volts(0));
        expect('filters' in b).toBe(false);
    });
});

describe('vibrating-wire strain', () => {
    it('computes G·(f² − f0²)/1000 and reads its parameters back', () => {
        const cal = vwStrainCalibration({ factor: 4.062, zeroHz: 950 })!;
        expect(cal.unit).toBe('µε');
        expect(applyCalibration(cal, 950)).toBeCloseTo(0, 9);
        expect(applyCalibration(cal, 1000)).toBeCloseTo((4.062 * (1000 ** 2 - 950 ** 2)) / 1000, 9);
        expect(vwStrainInputs(cal)).toEqual({ factor: 4.062, zeroHz: 950 });
        expect(vwStrainInputs({ type: 'linear', a: 1, b: 0 })).toEqual(VW_STRAIN_DEFAULTS);
        expect(vwStrainCalibration({ factor: NaN, zeroHz: 1 })).toBeNull();
    });

    it('is the strain preset of a gauge, and frequency its raw reading', () => {
        const gauge: ChannelConfig = { channel: 0, format: 'frequency', calibration: { type: 'identity', unit: 'Hz' }, unit: 'Hz' };
        const strain = withSensorType(gauge, 'strain', true);
        expect(strain.calibration).toEqual(vwStrainCalibration(VW_STRAIN_DEFAULTS));
        expect(withSensorType(strain, 'frequency', true).calibration).toEqual({ type: 'identity', unit: 'Hz' });
        expect(withSensorType(gauge, 'custom', true).calibration).toEqual({ type: 'linear', a: 1, b: 0, unit: 'Hz' });
    });
});
