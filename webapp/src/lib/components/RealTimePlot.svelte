<script lang="ts">
    import { onMount } from "svelte";
    import type { PlotTrace } from "$lib/plot/channel";
    import { lowerBound, upperBound, type DataPoint } from "$lib/plot/stream";
    import {
        computeValueRange,
        downsampleMinMax,
        fitTimeTicks,
        formatTimeTick,
        latestFinitePoint,
        selectTimeWindow,
        thresholdLabelBox,
    } from "$lib/plot/render";
    
    /** Component props. See the `@component` block below for each one. */
    interface Props {
        /** What to draw: the live snapshot over a window, or a trigger capture. */
        trace: PlotTrace;
        /** Unit of the plotted values, for the y axis, badges and threshold. */
        unit: string;
        /**
         * True when the values are calibrated from raw volts; the raw volts of the
         * latest sample are then shown next to Latest.
         */
        calibrated?: boolean;
        /** Trigger level, in `unit`: draws its line and label. Omitted outside trigger modes. */
        triggerLevel?: number;
        /** Fits the y axis to the data when true; otherwise uses `yMin`/`yMax`. */
        yAutoScale?: boolean;
        /** Lower y limit when `yAutoScale` is false. */
        yMin?: number;
        /** Upper y limit when `yAutoScale` is false. */
        yMax?: number;
        /** Mirrors the time axis. */
        invertX?: boolean;
        /** Mirrors the value axis. */
        invertY?: boolean;
        /** Badge naming what is plotted, such as `FILTERED`; `""` for none. */
        tag?: string;
    }
    
    let {
        trace,
        unit,
        calibrated = false,
        triggerLevel,
        yAutoScale = true,
        yMin = -1,
        yMax = 1,
        invertX = false,
        invertY = false,
        tag = ""
    }: Props = $props();

    /** The capture being shown, or `null` for the live trace. */
    const capture = $derived(trace.kind === 'capture' ? trace.capture : null);
    /** The samples being shown. */
    const points = $derived(trace.kind === 'capture' ? trace.capture.data : trace.data);
    
    let canvas: HTMLCanvasElement;
    /** 2D context, scaled by `devicePixelRatio` so drawing uses CSS pixels. Plain `let`, not reactive. */
    let ctx: CanvasRenderingContext2D;
    /** Id of the pending `requestAnimationFrame`, cancelled on unmount. */
    let animationFrame = 0;
    /** True while a render is queued, so many prop changes in one frame draw once. */
    let renderQueued = false;
    /** Canvas size in CSS pixels, set by {@link resizeCanvas}. */
    let plotWidth = 0;
    let plotHeight = 0;
    /**
     * Space around the plot area for tick labels and axis titles, in CSS pixels.
     * `left` is recomputed every frame by {@link layoutLeftMargin} from the widest
     * value label, so the labels and the y-axis title never overlap.
     */
    let margin = { top: 30, right: 40, bottom: 50, left: 80 };
    /** Font of the tick labels. */
    const TICK_FONT = '13px Inter, system-ui, sans-serif';
    /** Font of the axis titles. */
    const TITLE_FONT = '15px Inter, system-ui, sans-serif';
    /** Gap between the canvas edge and the rotated y-axis title, CSS pixels. */
    const EDGE_PAD = 6;
    /** Height of a line of {@link TITLE_FONT}; the width the rotated title takes up. */
    const TITLE_BAND = 18;
    /** Gap between the y-axis title and the value labels, and between labels and axis. */
    const LABEL_GAP = 8;
    /**
     * Preferred space between two time ticks, CSS pixels. Narrow plots may place ticks
     * closer, as long as their labels do not overlap (see `fitTimeTicks`).
     */
    const MIN_TIME_TICK_SPACING = 70;
    /** Running min/max of every value seen in live autoscale. Only grows until reset. */
    let stickyAutoExtrema: { min: number; max: number } | null = null;
    /** `tag` the extrema were collected for; a change resets them. */
    let lastTag = '';
    /** Y range of the last drawn frame, or `null` before data arrives. */
    let lastYRange: { low: number; high: number } | null = null;

    /**
     * Returns the y range of the last drawn frame, so the page can start manual limits
     * from what is on screen when autoscale is turned off.
     *
     * @returns `{ low, high }` in `unit`, or `null` when nothing has been drawn yet.
     */
    export function getDisplayedYRange(): { low: number; high: number } | null {
        return lastYRange ? { ...lastYRange } : null;
    }

    /** Number of horizontal grid intervals on the y axis. */
    const Y_GRID_DIVISIONS = 8;
    /** Smallest autoscale grid step, in `unit`. Keeps a flat signal from collapsing the axis. */
    const MIN_AUTO_Y_INTERVAL = 0.01;
    
    /** Trace color (one trace per plot). */
    const TRACE_COLOR = '#3B82F6';
    
    /**
     * Matches the canvas backing store to its on-screen size and the device pixel ratio.
     *
     * Sets `plotWidth`/`plotHeight` in CSS pixels and scales the context by
     * `devicePixelRatio`, so all later drawing uses CSS pixels and stays sharp on
     * high-DPI screens. Does nothing before the canvas is bound.
     */
    function resizeCanvas() {
        if (!canvas) return;
        
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        
        plotWidth = rect.width;
        plotHeight = rect.height;
        
        ctx = canvas.getContext('2d')!;
        ctx.scale(dpr, dpr);
    }
    
    /**
     * Draws the background grid: a vertical line at each time tick and 9 horizontal
     * lines (8 value intervals) across the plot area.
     *
     * @param timeTicks - Time ticks of this frame, from {@link getTimeTicks}.
     */
    function drawGrid(timeTicks: { x: number; label: string }[]) {
        if (!ctx) return;
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.1)';
        ctx.lineWidth = 1;
        
        // Vertical grid lines (time)
        for (const { x } of timeTicks) {
            ctx.beginPath();
            ctx.moveTo(x, margin.top);
            ctx.lineTo(x, plotHeight - margin.bottom);
            ctx.stroke();
        }
        
        // Horizontal grid lines (value)
        for (let i = 0; i <= 8; i++) {
            const y = margin.top + (i / 8) * (plotHeight - margin.top - margin.bottom);
            ctx.beginPath();
            ctx.moveTo(margin.left, y);
            ctx.lineTo(plotWidth - margin.right, y);
            ctx.stroke();
        }
    }
    
    /** Draws the x axis along the bottom and the y axis along the left of the plot area. */
    function drawAxes() {
        if (!ctx) return;
        
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
        ctx.lineWidth = 2;
        
        // X-axis (time)
        ctx.beginPath();
        ctx.moveTo(margin.left, plotHeight - margin.bottom);
        ctx.lineTo(plotWidth - margin.right, plotHeight - margin.bottom);
        ctx.stroke();
        
        // Y-axis (value)
        ctx.beginPath();
        ctx.moveTo(margin.left, margin.top);
        ctx.lineTo(margin.left, plotHeight - margin.bottom);
        ctx.stroke();
    }
    
    /**
     * Rounds a raw grid step up to 1, 2, 5 or 10 times a power of ten.
     *
     * @param value - Raw step, in `unit`.
     * @returns The rounded step, never below `MIN_AUTO_Y_INTERVAL`. Non-finite or
     *   non-positive input returns `MIN_AUTO_Y_INTERVAL`.
     */
    function niceStep(value: number): number {
        if (!Number.isFinite(value) || value <= 0) return MIN_AUTO_Y_INTERVAL;
        const exponent = Math.floor(Math.log10(value));
        const fraction = value / Math.pow(10, exponent);

        let niceFraction = 10;
        if (fraction <= 1) niceFraction = 1;
        else if (fraction <= 2) niceFraction = 2;
        else if (fraction <= 5) niceFraction = 5;

        return Math.max(MIN_AUTO_Y_INTERVAL, niceFraction * Math.pow(10, exponent));
    }

    /**
     * Turns data extrema into a y range with round grid lines.
     *
     * Pads the observed span by 20% (at least `MIN_AUTO_Y_INTERVAL` per division),
     * picks a {@link niceStep} for `Y_GRID_DIVISIONS` divisions, and snaps the lower
     * edge to a multiple of that step around the midpoint. Values are rounded to six
     * decimals to hide floating point noise in the labels.
     *
     * @param extrema - Data min and max, in `unit`.
     * @returns `low` and `high` edges of the axis and the grid `step`.
     */
    function normalizeAutoDisplayRange(extrema: { min: number; max: number }): { low: number; high: number; step: number } {
        // Fixed number of divisions: choose a round step that covers the padded span, then
        // center that span on the data and snap its lower edge to the step so ticks land
        // on round values.
        const midpoint = (extrema.min + extrema.max) / 2;
        const observedSpan = Math.max(extrema.max - extrema.min, MIN_AUTO_Y_INTERVAL * Y_GRID_DIVISIONS);
        const paddedSpan = Math.max(
            MIN_AUTO_Y_INTERVAL * Y_GRID_DIVISIONS,
            observedSpan * 1.2
        );
        const step = niceStep(paddedSpan / Y_GRID_DIVISIONS);
        const totalSpan = step * Y_GRID_DIVISIONS;
        const snappedLow = Math.floor((midpoint - (totalSpan / 2)) / step) * step;
        const low = Number(snappedLow.toFixed(6));
        const high = Number((low + totalSpan).toFixed(6));
        return { low, high, step };
    }

    /**
     * Formats a y tick label with enough decimals to tell neighboring ticks apart.
     *
     * @param value - Tick value, in `unit`.
     * @param step - Distance between ticks. Steps of 1 or more get 2 decimals; smaller
     *   steps get between 2 and 6.
     * @returns The formatted number, without unit.
     */
    function formatAxisValue(value: number, step: number): string {
        const decimals = step >= 1
            ? 2
            : Math.min(6, Math.max(2, Math.ceil(-Math.log10(step))));
        return value.toFixed(decimals);
    }

    /**
     * Returns the y range to draw.
     *
     * - `yAutoScale` off: `yMin`/`yMax` (falling back to -1 and 1), with `high` forced
     *   above `low`.
     * - A capture: the extrema of `points`, the whole capture so far. While the capture
     *   is collecting the range can widen as samples arrive, so every captured sample is
     *   inside the axis.
     * - Live: the union of `points` and every earlier call, kept in
     *   `stickyAutoExtrema`, so the axis grows but does not shrink or jitter.
     *
     * Autoscaled ranges go through {@link normalizeAutoDisplayRange}.
     *
     * @param points - Samples the range should cover.
     * @returns `{ low, high }` in `unit`, or `null` if autoscaling has no data yet.
     *
     * @remarks Side effect: in live autoscale this widens `stickyAutoExtrema`.
     */
    function getDisplayRange(points: DataPoint[]): { low: number; high: number } | null {
        if (!yAutoScale) {
            const low = Number.isFinite(yMin) ? yMin : -1;
            let high = Number.isFinite(yMax) ? yMax : 1;
            if (high <= low) high = low + 0.001;
            return { low, high };
        }

        if (capture) {
            const captureExtrema = computeValueRange(points);
            if (!captureExtrema) return null;
            const { low, high } = normalizeAutoDisplayRange(captureExtrema);
            return { low, high };
        }

        const currentExtrema = computeValueRange(points);
        if (!currentExtrema) {
            if (!stickyAutoExtrema) return null;
            const { low, high } = normalizeAutoDisplayRange(stickyAutoExtrema);
            return { low, high };
        }

        // Merge into the running extrema so the axis only widens; otherwise every new
        // batch would rescale the axis and the trace would jump.
        stickyAutoExtrema = stickyAutoExtrema
            ? {
                min: Math.min(stickyAutoExtrema.min, currentExtrema.min),
                max: Math.max(stickyAutoExtrema.max, currentExtrema.max)
            }
            : currentExtrema;

        const { low, high } = normalizeAutoDisplayRange(stickyAutoExtrema);
        return { low, high };
    }

    /**
     * Converts a value to a canvas y coordinate inside the plot area.
     *
     * @param value - Value in `unit`.
     * @param range - Axis edges from {@link getDisplayRange}.
     * @returns Y in CSS pixels. `range.high` maps to the top unless `invertY`. Values
     *   outside the range map outside the plot area and are not clamped.
     */
    function mapValueToY(value: number, range: { low: number; high: number }): number {
        const span = range.high - range.low;
        if (span <= 0) return margin.top;
        const normalized = (value - range.low) / span;
        const vertical = invertY ? normalized : (1 - normalized);
        return margin.top + vertical * (plotHeight - margin.top - margin.bottom);
    }

    /**
     * Returns the time range the x axis shows, in seconds on the axis: `[-windowSec, 0]`
     * for the live trace (0 is the newest sample), `[-pre, +post]` for a capture (0 is
     * the trigger), with the capture's own windows.
     */
    function getTimeAxisRange(): { start: number; end: number } {
        return trace.kind === 'capture'
            ? { start: -trace.capture.preWindowSec, end: trace.capture.postWindowSec }
            : { start: -trace.windowSec, end: 0 };
    }

    /**
     * Converts a time on the axis to a canvas x coordinate inside the plot area.
     *
     * @param axisTime - Seconds from the axis zero (negative before it); see
     *   {@link getTimeAxisRange}.
     * @returns X in CSS pixels: the range start at the left edge and its end at the
     *   right, or mirrored with `invertX`. Not clamped to the plot area.
     */
    function mapTimeToX(axisTime: number): number {
        const { start, end } = getTimeAxisRange();
        const offset = ((axisTime - start) / (end - start)) * (plotWidth - margin.left - margin.right);
        return invertX ? (plotWidth - margin.right) - offset : margin.left + offset;
    }

    /**
     * Returns the value tick labels for a y range, top to bottom: 9 labels for 8 grid
     * intervals. With no data (`range` null) they show a fixed -10 to 10 scale.
     *
     * @param range - Y range of this frame, from {@link getDisplayRange}.
     * @returns The labels, top grid line first.
     */
    function getValueTickLabels(range: { low: number; high: number } | null): string[] {
        const labels: string[] = [];
        for (let i = 0; i <= Y_GRID_DIVISIONS; i++) {
            const ratio = i / Y_GRID_DIVISIONS;
            if (range) {
                const span = range.high - range.low;
                const value = invertY ? range.low + ratio * span : range.high - ratio * span;
                labels.push(formatAxisValue(value, span / Y_GRID_DIVISIONS));
            } else {
                labels.push((10 - ratio * 20).toFixed(1));
            }
        }
        return labels;
    }

    /**
     * Sets `margin.left` so that, from the left edge, there is room for the rotated
     * y-axis title, a gap, the widest value label and another gap before the axis.
     *
     * @param valueLabels - Labels from {@link getValueTickLabels}.
     */
    function layoutLeftMargin(valueLabels: string[]) {
        if (!ctx) return;
        ctx.font = TICK_FONT;
        let widest = 0;
        for (const label of valueLabels) {
            widest = Math.max(widest, ctx.measureText(label).width);
        }
        margin.left = Math.ceil(EDGE_PAD + TITLE_BAND + LABEL_GAP + widest + LABEL_GAP);
    }

    /**
     * Returns the time ticks of this frame: round steps (1, 2 or 5 times a power of
     * ten) anchored at 0, about {@link MIN_TIME_TICK_SPACING} px apart; on a narrow plot
     * closer, down to what the measured labels need (at least four ticks where they
     * fit). All labels use one unit, given in the axis title.
     *
     * @returns Each tick's x in CSS pixels and its label, plus the label unit.
     */
    function getTimeTicks(): { ticks: { x: number; label: string }[]; unit: 'ms' | 's' } {
        const { start, end } = getTimeAxisRange();
        const width = Math.max(0, plotWidth - margin.left - margin.right);
        const measure = (label: string) => {
            if (!ctx) return label.length * 8;
            ctx.save();
            ctx.font = TICK_FONT;
            const w = ctx.measureText(label).width;
            ctx.restore();
            return w;
        };
        const axis = fitTimeTicks(start, end, width, measure, { preferredSpacingPx: MIN_TIME_TICK_SPACING });
        const ticks = axis.values.map((value) => ({
            x: mapTimeToX(value),
            label: formatTimeTick(value, axis.step, axis.unit)
        }));
        return { ticks, unit: axis.unit };
    }

    /**
     * Draws the time tick labels, value tick labels and both axis titles.
     *
     * Time labels sit under the grid lines from {@link getTimeTicks}. Value labels are
     * right-aligned {@link LABEL_GAP} px left of the axis, and the rotated y-axis title
     * sits in its own band at the left edge (see {@link layoutLeftMargin}).
     *
     * @param timeTicks - Time ticks of this frame.
     * @param timeUnit - Unit of the time labels.
     * @param valueLabels - Value labels of this frame, top to bottom.
     */
    function drawLabels(
        timeTicks: { x: number; label: string }[],
        timeUnit: 'ms' | 's',
        valueLabels: string[]
    ) {
        if (!ctx) return;
        
        ctx.fillStyle = 'rgba(255, 255, 255, 0.7)';
        ctx.font = TICK_FONT;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        
        for (const { x, label } of timeTicks) {
            ctx.fillText(label, x, plotHeight - margin.bottom + 5);
        }
        
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        valueLabels.forEach((label, i) => {
            const y = margin.top + (i / Y_GRID_DIVISIONS) * (plotHeight - margin.top - margin.bottom);
            ctx.fillText(label, margin.left - LABEL_GAP, y);
        });
        
        // Axis titles
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.font = TITLE_FONT;
        const timeTitle = capture ? 'Time from trigger' : 'Time';
        ctx.fillText(`${timeTitle} (${timeUnit})`, margin.left + (plotWidth - margin.left - margin.right) / 2, plotHeight - 5);
        
        ctx.save();
        ctx.translate(EDGE_PAD + TITLE_BAND / 2, margin.top + (plotHeight - margin.top - margin.bottom) / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.textBaseline = 'middle';
        ctx.fillText(`Value (${unit})`, 0, 0);
        ctx.restore();
    }
    
    /** Draws a dashed red vertical line at the trigger (0 s) of a capture. */
    function drawTriggerLine() {
        if (!ctx || !capture) return;
        const x = mapTimeToX(0);
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.8)';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]);
        ctx.beginPath();
        ctx.moveTo(x, margin.top);
        ctx.lineTo(x, plotHeight - margin.bottom);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    /**
     * Draws a dashed amber horizontal line at `triggerLevel`. Its value is labelled
     * once, in the top margin, by `render` (see {@link drawThresholdLabel}).
     *
     * Skipped unless the level is a number inside the current y range.
     *
     * @param range - Y range of this frame, from {@link getDisplayRange}.
     */
    function drawThresholdLine(range: { low: number; high: number } | null) {
        if (!ctx || !range || typeof triggerLevel !== 'number' || Number.isNaN(triggerLevel)) return;
        if (triggerLevel < range.low || triggerLevel > range.high) return;

        const y = mapValueToY(triggerLevel, range);
        ctx.strokeStyle = 'rgba(255, 193, 7, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(margin.left, y);
        ctx.lineTo(plotWidth - margin.right, y);
        ctx.stroke();
        ctx.setLineDash([]);
    }

    /**
     * Draws the threshold label in a small box in the top margin, above the plot area,
     * so it never covers the trace. Text wider than the plot area is clipped to the box.
     *
     * @param text - Label text.
     */
    function drawThresholdLabel(text: string) {
        if (!ctx) return;
        ctx.save();
        ctx.font = '11px Inter, system-ui, sans-serif';
        const box = thresholdLabelBox(margin.left, plotWidth - margin.right, margin.top, ctx.measureText(text).width);
        if (box.width <= 0 || box.height <= 0) {
            ctx.restore();
            return;
        }
        ctx.fillStyle = 'rgba(234, 179, 8, 0.18)';
        ctx.strokeStyle = 'rgba(255, 193, 7, 0.9)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(box.x, box.y, box.width, box.height, 4);
        ctx.fill();
        ctx.stroke();
        ctx.clip();
        ctx.fillStyle = 'rgba(255, 193, 7, 0.95)';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, box.x + 6, box.y + box.height / 2);
        ctx.restore();
    }

    /**
     * Draws a small rounded label, right-aligned to `x`.
     *
     * @param text - Label text.
     * @param x - Right edge of the badge, CSS pixels.
     * @param y - Top edge of the badge, CSS pixels. The badge is 18 px tall.
     * @param fill - CSS fill color.
     * @param stroke - CSS border color.
     */
    function drawBadge(text: string, x: number, y: number, fill: string, stroke: string) {
        if (!ctx) return;
        ctx.save();
        ctx.font = '11px Inter, system-ui, sans-serif';
        const width = ctx.measureText(text).width + 12;
        const height = 18;
        ctx.fillStyle = fill;
        ctx.strokeStyle = stroke;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(x - width, y, width, height, 6);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x - 6, y + height / 2);
        ctx.restore();
    }

    /**
     * Returns the time, in Unix epoch ms, at 0 s on the time axis.
     *
     * For a capture this is the trigger. For the live trace it is the newest sample's
     * own time, so the time axis is sample time from the box and does not depend on the
     * browser clock or on network delay (the lag badge shows that). The plot is redrawn
     * when new samples arrive, so the trace moves in steps of one message.
     *
     * @returns Zero time in Unix epoch ms, or `Date.now()` with no samples.
     */
    function getZeroTime(): number {
        if (capture) return capture.triggerTime;
        const latestTimestamp = points[points.length - 1]?.timestamp;
        return typeof latestTimestamp === 'number' && Number.isFinite(latestTimestamp) ? latestTimestamp : Date.now();
    }

    /**
     * Returns the sample at the plot's "t = 0" position, used for the source clock and
     * lag badges under the plot.
     *
     * @returns For a capture, the sample that fired the trigger; otherwise the last
     *   sample. `null` when there are no samples.
     */
    function getZeroTimePoint(): DataPoint | null {
        const index = capture ? lowerBound(points, capture.triggerTime) : points.length - 1;
        return points[index] ?? points[points.length - 1] ?? null;
    }

    /**
     * Formats a Unix epoch ms time as a local wall-clock time string.
     *
     * @param timestampMs - Unix epoch milliseconds.
     * @returns The browser's `toLocaleTimeString()` output.
     */
    function formatSourceClock(timestampMs: number): string {
        return new Date(timestampMs).toLocaleTimeString();
    }

    /**
     * Formats a delay for the lag badge, picking ms, s, m or h by size.
     *
     * @param ms - Delay in milliseconds.
     * @returns The formatted delay, or `--` for negative or non-finite input.
     */
    function formatLag(ms: number): string {
        if (!Number.isFinite(ms) || ms < 0) return '--';
        if (ms < 1000) return `${Math.round(ms)}ms`;
        if (ms < 60000) return `${(ms / 1000).toFixed(2)}s`;
        if (ms < 3600000) return `${(ms / 60000).toFixed(1)}m`;
        return `${(ms / 3600000).toFixed(2)}h`;
    }
    
    
    /**
     * Returns the samples that fall inside the visible time window.
     *
     * A capture is exactly its window. The live trace keeps the `windowSec` seconds
     * ending at the newest sample, plus the nearest sample outside each edge so the line
     * runs to the border (where the canvas clips it).
     *
     * @returns The capture's samples, or a new array.
     */
    function getVisiblePoints(): DataPoint[] {
        if (trace.kind === 'capture' || points.length === 0) return points;
        const zeroTime = getZeroTime();
        return selectTimeWindow(points, zeroTime - trace.windowSec * 1000, zeroTime, true);
    }

    /**
     * Counts the samples with a value inside the visible time window (the same window
     * {@link getVisiblePoints} uses, without the neighbors past each edge and without
     * gap markers). Counts in place over the window's index range, without copying it.
     *
     * @returns Number of samples on screen.
     */
    function countVisibleSamples(): number {
        const zeroTime = getZeroTime();
        const { start, end } = getTimeAxisRange();
        // Same bounds as `selectTimeWindow(points, start, end)`.
        const to = upperBound(points, zeroTime + end * 1000);
        let count = 0;
        for (let i = lowerBound(points, zeroTime + start * 1000); i < to; i++) {
            if (Number.isFinite(points[i].value)) count++;
        }
        return count;
    }

    /**
     * Draws the trace for the visible samples, clipped to the plot area.
     *
     * Downsamples to a min/max pair per pixel column (spikes stay visible, gaps are
     * kept) and draws one path. The path is broken at every `NaN` value (a missing
     * sample or a gap in the stream) and wherever time goes backward, so gaps are never
     * bridged. Everything is clipped to the plot rectangle, so values outside a fixed y
     * range, or points just past the time window, cannot draw over the axes or labels.
     *
     * @param visibleData - Samples to draw, sorted by time (see {@link getVisiblePoints}).
     * @param range - Y range of this frame.
     * @param zeroTime - Time at 0 s on the axis, Unix epoch ms (see {@link getZeroTime}).
     * @param color - CSS stroke color.
     */
    function drawDataLine(
        visibleData: DataPoint[],
        range: { low: number; high: number },
        zeroTime: number,
        color: string
    ) {
        if (!ctx || visibleData.length < 1) return;

        // Buffers are kept sorted by the page; sort defensively if they are not.
        let isMonotonic = true;
        for (let i = 1; i < visibleData.length; i++) {
            if (visibleData[i].timestamp < visibleData[i - 1].timestamp) {
                isMonotonic = false;
                break;
            }
        }
        const orderedData = isMonotonic
            ? visibleData
            : [...visibleData].sort((a, b) => a.timestamp - b.timestamp);
        // About two points (min and max) per pixel column, so spikes stay visible at any
        // sample rate; NaN gaps are kept.
        const sampledData = downsampleMinMax(
            orderedData,
            Math.max(16, Math.floor(plotWidth - margin.left - margin.right))
        );

        ctx.save();
        ctx.beginPath();
        ctx.rect(
            margin.left,
            margin.top,
            Math.max(0, plotWidth - margin.left - margin.right),
            Math.max(0, plotHeight - margin.top - margin.bottom)
        );
        ctx.clip();

        ctx.strokeStyle = color;
        ctx.lineWidth = 1.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();

        let hasActiveSegment = false;
        let previousTimestamp = Number.NaN;

        for (const point of sampledData) {
            // A NaN value is a missing sample or a gap in the stream: end the line here so
            // the gap is not bridged.
            if (!point || !Number.isFinite(point.timestamp) || !Number.isFinite(point.value)) {
                hasActiveSegment = false;
                continue;
            }

            const x = mapTimeToX((point.timestamp - zeroTime) / 1000);
            const y = mapValueToY(point.value, range);

            const nonMonotonicTime = Number.isFinite(previousTimestamp) && point.timestamp <= previousTimestamp;
            if (!hasActiveSegment || nonMonotonicTime) {
                ctx.moveTo(x, y);
                hasActiveSegment = true;
            } else {
                ctx.lineTo(x, y);
            }
            previousTimestamp = point.timestamp;
        }

        ctx.stroke();
        ctx.restore();
    }
    
    /**
     * Redraws the whole canvas: background, grid, axes, trace, level line, trigger
     * line, labels and the `tag` badge, or "No Data Available" when there are no samples.
     * Does nothing until the canvas and context exist.
     */
    function render() {
        if (!ctx || !canvas) {
            return;
        }
        
        // Clear canvas
        ctx.clearRect(0, 0, plotWidth, plotHeight);
        
        // Draw background
        ctx.fillStyle = 'rgba(0, 0, 0, 0.1)';
        ctx.fillRect(0, 0, plotWidth, plotHeight);
        
        // One y range per frame, from the samples actually drawn, shared by the trace,
        // the threshold line and the labels so they always agree.
        const visibleData = getVisiblePoints();
        const range = getDisplayRange(visibleData);
        lastYRange = range;

        // The left margin depends on the value labels, and everything else on the margin.
        const valueLabels = getValueTickLabels(range);
        layoutLeftMargin(valueLabels);
        const { ticks: timeTicks, unit: timeUnit } = getTimeTicks();

        drawGrid(timeTicks);
        drawAxes();

        // Draw data
        if (range && visibleData.length > 0) {
            drawDataLine(visibleData, range, getZeroTime(), TRACE_COLOR);
        }

        drawThresholdLine(range);
        // The trigger level is labelled once, in the top margin, even when the line is
        // outside the y range.
        if (typeof triggerLevel === 'number' && Number.isFinite(triggerLevel)) {
            drawThresholdLabel(`Trig level ${triggerLevel.toFixed(3)} ${unit}`);
        }
        
        // Draw trigger line
        drawTriggerLine();
        
        // Draw labels
        drawLabels(timeTicks, timeUnit, valueLabels);

        if (tag) {
            drawBadge(tag, plotWidth - margin.right - 6, margin.top + 6, 'rgba(34, 197, 94, 0.18)', 'rgba(34, 197, 94, 0.8)');
        }
        
        // Draw "No Data" message if no data
        if (points.length === 0) {
            ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
            ctx.font = '16px Inter, system-ui, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('No Data Available', plotWidth / 2, plotHeight / 2);
        }
    }

    /**
     * Queues one {@link render} on the next animation frame. Further calls before that
     * frame are ignored, so a burst of prop changes costs one draw.
     */
    function scheduleRender() {
        if (renderQueued) return;
        renderQueued = true;
        animationFrame = requestAnimationFrame(() => {
            renderQueued = false;
            render();
        });
    }
    
    /**
     * Sizes the canvas, draws the first frame, and redraws whenever the canvas changes
     * size (layout changes such as the camera column opening) or the window resizes
     * (which also covers zoom changing the device pixel ratio). The cleanup stops both
     * and cancels any queued frame.
     */
    onMount(() => {
        resizeCanvas();
        scheduleRender();

        const handleResize = () => {
            resizeCanvas();
            scheduleRender();
        };

        const observer = new ResizeObserver(handleResize);
        observer.observe(canvas);
        window.addEventListener('resize', handleResize);

        return () => {
            observer.disconnect();
            window.removeEventListener('resize', handleResize);
            if (animationFrame) cancelAnimationFrame(animationFrame);
        };
    });
    
    /**
     * Resets the live autoscale extrema when autoscale is turned off or the live
     * buffer is cleared, so the axis can shrink again, then schedules a redraw.
     */
    $effect(() => {
        // A new tag (filtered or raw values) is another trace; let autoscale start over.
        if (tag !== lastTag) {
            lastTag = tag;
            stickyAutoExtrema = null;
        }
        if (!yAutoScale) {
            stickyAutoExtrema = null;
        } else if (trace.kind === 'live' && trace.data.length === 0) {
            stickyAutoExtrema = null;
        }
        scheduleRender();
    });

    /**
     * Redraws when the trace or any display setting changes, so axis, window and badge
     * changes show at once rather than with the next batch of data.
     */
    $effect(() => {
        // Bare reads register these props as dependencies.
        trace; unit; triggerLevel; yMin; yMax; invertX; invertY; tag;
        scheduleRender();
    });
</script>

<!--
@component
Live line plot of one LabJack channel, drawn on a `<canvas>`. Used by the plot page
`/labjacks/plots/[asset_number]`, which subscribes to the channel, calibrates the
samples and passes them in. This component does no NATS I/O.

What it draws (`trace`):
- `live`: the x axis shows the last `windowSec` seconds, newest at the right (left with
  `invertX`). The right edge is the newest sample's own time (sample time, not the
  browser clock).
- `capture`: a trigger capture, from its `preWindowSec` before to its `postWindowSec`
  after the trigger, with the trigger at 0 s and a dashed line there. With autoscale,
  the y range covers every captured sample, so it can widen while the capture is
  collecting.

Rendering: redraws are batched to one per animation frame. Each frame keeps only
samples inside the window, sorts them if needed, and downsamples to a min/max pair per
pixel column so spikes stay visible at any sample rate. The path breaks at every `NaN`
value (missing sample or stream gap) and is clipped to the plot area. With autoscale the y axis snaps to round 1/2/5 grid
steps and only widens for the live trace until autoscale is turned off or its data is
emptied. Below the canvas: the number of samples inside the visible window, source
clock and lag at t = 0 (the newest sample, or the trigger sample of a capture; lag is
hidden for a capture), and the latest value.

Props:
- `trace: PlotTrace`: `{ kind: 'live', data, windowSec }` or `{ kind: 'capture', capture }`.
  A sample's `timestamp` is Unix epoch ms; `sourceTimestamp` and `receivedAt` (both
  epoch ms, optional) feed the source clock and lag badges.
- `unit: string`: unit of the plotted values, for the value axis, threshold and badges.
- `calibrated?: boolean`: the values are calibrated; shows the latest raw volts next
  to Latest. Default `false`.
- `triggerLevel?: number`: trigger level, in `unit`; draws the level line and a
  `Trig level` label in the top margin. No default.
- `yAutoScale?: boolean`: fit the y axis to the data. Default `true`.
- `yMin?: number`, `yMax?: number`: fixed y limits when autoscale is off. Defaults
  `-1` and `1`.
- `invertX?: boolean`, `invertY?: boolean`: mirror an axis. Default `false`.
- `tag?: string`: badge naming what is plotted, such as `FILTERED`. Default `""`.

Events: none. The component only reads its props.
-->

<div class="w-full h-80 bg-base-200 rounded-lg overflow-hidden flex-shrink-0">
    <canvas
        bind:this={canvas}
        class="w-full h-full"
        style="display: block;"
    ></canvas>
</div>

<div class="mt-3 text-sm text-base-content/70 flex-shrink-0">
    {#if points.length > 0}
        {@const zeroPoint = getZeroTimePoint()}
        {@const latestPoint = latestFinitePoint(points)}
        {@const zeroSourceTimestamp = (typeof zeroPoint?.sourceTimestamp === 'number' && Number.isFinite(zeroPoint.sourceTimestamp)) ? zeroPoint.sourceTimestamp : null}
        {@const lagReferenceTimestamp = (typeof zeroPoint?.receivedAt === 'number' && Number.isFinite(zeroPoint.receivedAt)) ? zeroPoint.receivedAt : zeroPoint?.timestamp}
        {@const zeroLagMs = zeroSourceTimestamp !== null && typeof lagReferenceTimestamp === 'number' ? Math.max(0, lagReferenceTimestamp - zeroSourceTimestamp) : null}
        <div class="flex justify-between items-center gap-2 flex-wrap">
            <div class="flex items-center gap-2 flex-wrap">
                <span class="badge badge-outline badge-sm" title="Samples inside the visible time window">
                    Data Points: {countVisibleSamples()}
                </span>
                {#if zeroSourceTimestamp !== null}
                    <span class="badge badge-secondary badge-sm">
                        t=0 Src: {formatSourceClock(zeroSourceTimestamp)}
                    </span>
                {/if}
            </div>
            <div class="flex items-center gap-2 flex-wrap justify-end">
                <!-- Lag is meaningful only for live data, not a capture. -->
                {#if zeroLagMs !== null && !capture}
                    <span class="badge badge-accent badge-sm">
                        Lag: {formatLag(zeroLagMs)}
                    </span>
                {/if}
                <span class="badge badge-primary badge-sm">
                    Latest: {latestPoint ? latestPoint.value.toFixed(3) : '--'} {unit}
                </span>
                {#if calibrated}
                    <span class="badge badge-ghost badge-sm" title="Raw reading of the latest sample, before calibration">
                        Raw: {latestPoint && typeof latestPoint.raw === 'number' && Number.isFinite(latestPoint.raw) ? latestPoint.raw.toFixed(4) : '--'} V
                    </span>
                {/if}
            </div>
        </div>
    {:else}
        <!-- Same badges as above, so the height does not change when data arrives. -->
        <div class="flex justify-between items-center">
            <span class="badge badge-outline badge-sm">
                Data Points: 0
            </span>
            <span class="badge badge-primary badge-sm">
                Latest: -- {unit}
            </span>
        </div>
    {/if}
</div>
