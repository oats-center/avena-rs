import { describe, expect, it } from 'vitest';
import { decimate, readReportPayload, renderReport, type ReportPayload } from './report';

describe('decimate', () => {
    const fs = 1000;
    const times = Float64Array.from({ length: 10000 }, (_, i) => 5000 + i);

    it('keeps a short even stretch as it is', () => {
        const out = decimate(times.subarray(0, 4), [1.234567, Number.NaN, -2, 3], 5000, fs, 4000);
        expect(out).toEqual({ t0: 0, dt: 0.001, y: [1.2346, null, -2, 3] });
    });

    it('keeps the peaks of a long stretch, at about their times', () => {
        const values = new Float64Array(10000);
        values[1234] = 9;
        values[7777] = -7;
        const out = decimate(times, values, 5000, fs, 400);
        expect(out.y.length).toBeLessThanOrEqual(400);
        expect(Math.max(...(out.y as number[]))).toBe(9);
        expect(Math.min(...(out.y as number[]))).toBe(-7);
        expect(out.t0 + out.y.indexOf(9) * out.dt).toBeCloseTo(1.234, 1);
        expect(out.t0 + out.y.indexOf(-7) * out.dt).toBeCloseTo(7.777, 1);
    });

    it('leaves a gap empty', () => {
        const gapped = Float64Array.from({ length: 2000 }, (_, i) => (i < 1000 ? i : i + 8000));
        const out = decimate(gapped, new Float64Array(2000).fill(1), 0, fs, 200);
        const at = (seconds: number) => out.y[Math.round((seconds - out.t0) / out.dt)];
        expect(at(0.5)).toBe(1);
        expect(at(5)).toBeNull();
        expect(at(9.5)).toBe(1);
    });
});

describe('renderReport', () => {
    const payload: ReportPayload = {
        device: 'A <b>&</b> "box"',
        startMs: 0,
        endMs: 1000,
        timeZone: 'UTC',
        zone: 'UTC',
        rateHz: 1000,
        range: '±10 V',
        channels: [{ name: '</script><script>alert(1)</script>', unit: 'V', geophone: false }],
        events: [],
        overview: null,
        notes: []
    };

    it('embeds the payload so that it cannot end the script, and reads back', () => {
        const html = renderReport(payload);
        expect(html).toContain('<title>A &lt;b&gt;&amp;&lt;/b&gt; &quot;box&quot;</title>');
        expect(html.match(/<\/script>/g)).toHaveLength(2);
        expect(html).not.toContain('__DATA__');
        expect(readReportPayload(html)).toEqual(payload);
    });

    it('carries a script that parses', () => {
        const script = /<script>([\s\S]*?)<\/script>/.exec(renderReport(payload))![1];
        expect(script.length).toBeGreaterThan(5000);
        expect(() => new Function(script)).not.toThrow();
    });

    it('asks for nothing from the network', () => {
        const html = renderReport(payload);
        expect(html).not.toMatch(/https?:\/\//);
        expect(html).not.toMatch(/<link|<img|<iframe|src=|@import|url\(|fetch\(|XMLHttpRequest/);
    });
});
