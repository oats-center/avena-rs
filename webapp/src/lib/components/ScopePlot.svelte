<script lang="ts">
    import { onMount } from "svelte";
    import { lowerBound, upperBound } from "$lib/plot/stream";
    import {
        computeValueRange,
        downsampleMinMax,
        fitTimeTicks,
        fitYRange,
        formatAxisValue,
        formatClock,
        formatCursorSpan,
        formatTimeTick,
        nearestPoint,
        niceStepUp,
        stableYRange,
        valueAxisTicks,
        type AxisRange,
        type PlotAxis,
        type PlotSeries
    } from "$lib/plot/render";

    /** Component props. See the `@component` block below. */
    interface Props {
        /** Traces to draw, in rail order. */
        series: PlotSeries[];
        /** Time axis: the live window or a capture. */
        axis: PlotAxis;
        /** One row per trace instead of one shared value axis. */
        stacked: boolean;
        /**
         * Trigger marks to draw and drag; `null` for none. A `level` of `null` leaves
         * out the level line (the source's row is not in the level's unit).
         */
        trigger?: { channel: number; level: number | null; position: number } | null;
        /** Whether the two time cursors and their readout are shown. */
        cursors?: boolean;
        /** A change of this value lets the live autoscale start over. */
        resetKey?: unknown;
        /** Called with the new level while the level tag is dragged. */
        onlevel?: (level: number) => void;
        /** Called with the new position, 0 to 95 %, while the T tag is dragged. */
        onposition?: (percent: number) => void;
    }

    let { series, axis, stacked, trigger = null, cursors = false, resetKey = null, onlevel, onposition }: Props = $props();

    /** Least height a value tick gets, CSS pixels: it sets how many ticks a row has. */
    const Y_TICK_SPACING = 45;
    /** Gap between stacked rows and between labels and the plot, CSS pixels. */
    const ROW_GAP = 10;
    const LABEL_GAP = 6;
    /** Height of the time labels under the last row, CSS pixels. */
    const TIME_BAND = 22;

    /** One value axis with the traces drawn on it. */
    interface Row {
        series: PlotSeries[];
        top: number;
        bottom: number;
        low: number;
        high: number;
        /** Distance between the value ticks. */
        step: number;
        /** Value ticks, ascending: grid lines and labels. */
        ticks: number[];
    }

    let wrap: HTMLDivElement;
    let canvas: HTMLCanvasElement;
    let probe: HTMLSpanElement;
    /** 2D context, scaled by `devicePixelRatio` so drawing uses CSS pixels. */
    let ctx: CanvasRenderingContext2D | null = null;
    /** Canvas size in CSS pixels. */
    let width = 0;
    let height = 0;
    /** Colours and font read from the page's CSS, see {@link readStyle}. */
    let style = { grid: "", text: "", muted: "", mark: "", font: "monospace", colors: new Map<string, string>() };
    let frameHandle = 0;
    let renderQueued = false;
    /** Range drawn last per row in live autoscale, which `stableYRange` holds steady. */
    const sticky = new Map<string, AxisRange>();
    /** Rows and plot edges of the last frame, for hit testing and dragging. */
    let rows: Row[] = [];
    let plotLeft = 0;
    /** Pointer position over the canvas in CSS pixels, or `null` when outside. */
    let pointer: { x: number; y: number } | null = null;
    /** Where the trigger tags sit, CSS pixels; `null` without trigger marks. */
    let marks = $state.raw<{ levelY: number | null; levelText: string; positionX: number } | null>(null);
    /** The two cursors, as shares of the plot width from its left edge. */
    let cursorAt = $state.raw<[number, number]>([1 / 3, 2 / 3]);
    /** Where the cursor handles sit and what the readout says; `null` while hidden. */
    let cursorInfo = $state.raw<{ xs: number[]; bottom: number; span: string; values: { name: string; colorVar: string; text: string }[] } | null>(null);
    /** {@link cursorInfo} as text, to replace it only when it changes. */
    let cursorKey = "";
    /** Hover readout: where, the time, and one value per trace. */
    let hover = $state.raw<{ x: number; flip: boolean; time: string; values: { name: string; colorVar: string; text: string }[] } | null>(null);

    /** Changes only when the set of traces does, not on every new batch. */
    const seriesKey = $derived(series.map((s) => s.channel).join(","));
    const live = $derived(axis.kind === "live");
    const plotHeight = $derived(stacked ? Math.max(400, series.length * 160) : 400);

    /**
     * Returns the Y range last drawn for a channel, so manual limits can start from
     * what is on screen.
     *
     * @param channel - LabJack channel number.
     * @returns `{ low, high }` in the channel's unit, or `null` when it is not drawn.
     */
    export function getDisplayedYRange(channel: number): { low: number; high: number } | null {
        const row = rows.find((candidate) => candidate.series.some((s) => s.channel === channel));
        return row ? { low: row.low, high: row.high } : null;
    }

    /** Reads grid, label, mark and trace colours and the mono font from the page's CSS. */
    function readStyle() {
        const css = getComputedStyle(wrap);
        const mark = getComputedStyle(probe);
        const colors = new Map<string, string>();
        for (let i = 0; i < 8; i++) colors.set(`--s${i}`, css.getPropertyValue(`--s${i}`).trim());
        style = {
            grid: css.getPropertyValue("--grid").trim(),
            text: css.color,
            muted: css.getPropertyValue("--muted").trim(),
            mark: mark.color,
            font: mark.fontFamily || "monospace",
            colors
        };
    }

    /**
     * Matches the canvas backing store to its on-screen size and the device pixel
     * ratio, then draws at once so the cleared canvas is never shown.
     */
    function resize() {
        if (!canvas || !wrap) return;
        const rect = wrap.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        width = rect.width;
        height = rect.height;
        canvas.width = Math.max(1, Math.round(width * dpr));
        canvas.height = Math.max(1, Math.round(height * dpr));
        ctx = canvas.getContext("2d");
        ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
        readStyle();
        render();
    }

    /** Time range of the axis in seconds, and the Unix ms at its 0. */
    function timeAxis(): { start: number; end: number; zero: number } {
        if (axis.kind === "capture") {
            return { start: -axis.preWindowSec, end: axis.postWindowSec, zero: axis.triggerTime };
        }
        let newest = Number.NEGATIVE_INFINITY;
        for (const { data } of series) {
            if (data.length > 0) newest = Math.max(newest, data[data.length - 1].timestamp);
        }
        return { start: -axis.windowSec, end: 0, zero: Number.isFinite(newest) ? newest : Date.now() };
    }

    /**
     * Returns the Y range of a row: the first trace's manual limits, else the data in
     * view with a tenth of its span to spare on each side (`fitYRange`). A live range
     * widens at once and narrows only for a clearly smaller signal (`stableYRange`),
     * so the axis does not move with every batch; a capture is fitted as it is.
     */
    function rowRange(key: string, members: PlotSeries[], from: number, to: number): AxisRange {
        const manual = members[0]?.yRange;
        if (manual) return { low: manual.min, high: manual.max };
        let extrema: { min: number; max: number } | null = null;
        for (const { data } of members) {
            const range = computeValueRange(data, lowerBound(data, from), upperBound(data, to));
            if (range) extrema = extrema ? { min: Math.min(extrema.min, range.min), max: Math.max(extrema.max, range.max) } : range;
        }
        if (!extrema) return sticky.get(key) ?? { low: -1, high: 1 };
        const fit = fitYRange(extrema);
        if (!live) return fit;
        const range = stableYRange(sticky.get(key) ?? null, fit);
        sticky.set(key, range);
        return range;
    }

    /**
     * Redraws the canvas: per row the grid, value labels and traces, then the time
     * labels, the trigger level and position lines, the cursors, and the hover line
     * with a dot on each trace. Also places the trigger tags and cursor handles and
     * fills the hover and cursor readouts.
     */
    function render() {
        if (!ctx || width <= 0 || height <= 0) return;
        const g = ctx;
        const time = timeAxis();
        const fromMs = time.zero + time.start * 1000;
        const toMs = time.zero + time.end * 1000;
        g.clearRect(0, 0, width, height);
        g.font = `12px ${style.font}`;

        // Rows and their ranges first: the left edge depends on the widest value label.
        const groups = stacked ? series.map((s) => [s]) : series.length > 0 ? [series] : [];
        const rowHeight = (height - TIME_BAND - ROW_GAP * Math.max(0, groups.length - 1)) / Math.max(1, groups.length);
        rows = groups.map((members, i) => {
            const top = i * (rowHeight + ROW_GAP);
            const key = stacked ? String(members[0].channel) : "all";
            const range = rowRange(key, members, fromMs, toMs);
            const ticks = valueAxisTicks(range.low, range.high, Math.min(7, Math.max(3, Math.floor(rowHeight / Y_TICK_SPACING) + 1)));
            return { series: members, top, bottom: top + rowHeight, ...range, step: ticks.step, ticks: ticks.values };
        });
        // One label per tick; the top one carries the unit.
        const labels = rows.map((row) =>
            row.ticks.map((value, i, all) => {
                const text = formatAxisValue(value, row.step);
                return i === all.length - 1 ? `${text} ${row.series[0].unit}` : text;
            })
        );
        let widest = 30;
        for (const text of labels.flat()) widest = Math.max(widest, g.measureText(text).width);
        const left = Math.ceil(widest + LABEL_GAP);
        const right = width;
        const span = Math.max(1, right - left);
        plotLeft = left;
        const xOf = (seconds: number) => left + ((seconds - time.start) / (time.end - time.start)) * span;
        const yOf = (row: Row, value: number) => row.top + ((row.high - value) / (row.high - row.low)) * (row.bottom - row.top);

        const ticks = fitTimeTicks(time.start, time.end, span, (label) => g.measureText(label).width);

        rows.forEach((row, index) => {
            g.strokeStyle = style.grid;
            g.lineWidth = 1;
            g.beginPath();
            // The row's top and bottom edge, then a line per value tick.
            for (const y of [Math.round(row.top) + 0.5, Math.round(row.bottom) - 0.5, ...row.ticks.map((value) => Math.round(yOf(row, value)) + 0.5)]) {
                g.moveTo(left, y);
                g.lineTo(right, y);
            }
            for (const value of ticks.values) {
                const x = Math.round(xOf(value)) + 0.5;
                g.moveTo(x, row.top);
                g.lineTo(x, row.bottom);
            }
            g.stroke();

            g.fillStyle = style.muted;
            g.textAlign = "right";
            labels[index].forEach((text, i) => {
                // A label at an edge of the row stays inside it.
                const y = yOf(row, row.ticks[i]);
                g.textBaseline = y - row.top < 7 ? "top" : row.bottom - y < 7 ? "bottom" : "middle";
                g.fillText(text, left - LABEL_GAP, y);
            });

            g.save();
            g.beginPath();
            g.rect(left, row.top, span, row.bottom - row.top);
            g.clip();
            g.lineWidth = 1.6;
            g.lineJoin = "round";
            for (const s of row.series) {
                // One neighbour past each edge, so the line runs to the border.
                const from = Math.max(0, lowerBound(s.data, fromMs) - 1);
                const to = Math.min(s.data.length, upperBound(s.data, toMs) + 1);
                // About two points (min and max) per pixel column: spikes stay visible.
                const points = downsampleMinMax(s.data, Math.max(16, Math.floor(span)), from, to);
                g.strokeStyle = style.colors.get(s.colorVar) || style.muted;
                g.beginPath();
                let drawing = false;
                for (const point of points) {
                    // A NaN value is a missing sample or a gap: end the line, never bridge it.
                    if (!Number.isFinite(point.value)) {
                        drawing = false;
                        continue;
                    }
                    const x = xOf((point.timestamp - time.zero) / 1000);
                    const y = yOf(row, point.value);
                    if (drawing) g.lineTo(x, y);
                    else g.moveTo(x, y);
                    drawing = true;
                }
                g.stroke();
            }
            g.restore();
        });

        // Time labels under the last row; the ends carry the unit and stay inside the canvas.
        g.fillStyle = style.muted;
        g.textBaseline = "bottom";
        ticks.values.forEach((value, i, all) => {
            const x = xOf(value);
            const text = formatTimeTick(value, ticks.step, ticks.unit).replace("-", "−");
            const edge = i === 0 || i === all.length - 1;
            g.textAlign = x - left < 24 ? "left" : right - x < 24 ? "right" : "center";
            g.fillText(edge ? `${text} ${ticks.unit}` : text, x, height);
        });

        const bottom = rows.length > 0 ? rows[rows.length - 1].bottom : 0;
        let nextMarks: typeof marks = null;
        const sourceRow = trigger ? rows.find((row) => row.series.some((s) => s.channel === trigger.channel)) : undefined;
        if (trigger && sourceRow) {
            const positionX = left + (trigger.position / 100) * span;
            const levelY = trigger.level === null ? null : yOf(sourceRow, trigger.level);
            g.strokeStyle = style.mark;
            g.lineWidth = 1;
            g.beginPath();
            g.moveTo(Math.round(positionX) + 0.5, 0);
            g.lineTo(Math.round(positionX) + 0.5, bottom);
            g.stroke();
            if (levelY !== null && levelY >= sourceRow.top && levelY <= sourceRow.bottom) {
                g.setLineDash([5, 5]);
                g.beginPath();
                g.moveTo(left, Math.round(levelY) + 0.5);
                g.lineTo(right, Math.round(levelY) + 0.5);
                g.stroke();
                g.setLineDash([]);
            }
            nextMarks = {
                levelY: levelY === null ? null : Math.round(Math.min(sourceRow.bottom, Math.max(sourceRow.top, levelY))),
                // The axis formatter, to the step the tag can be dragged by.
                levelText: trigger.level === null ? "" : formatAxisValue(trigger.level, niceStepUp((sourceRow.high - sourceRow.low) / 200)),
                positionX: Math.round(positionX)
            };
        }
        if (nextMarks?.levelY !== marks?.levelY || nextMarks?.levelText !== marks?.levelText || nextMarks?.positionX !== marks?.positionX) {
            marks = nextMarks;
        }

        let nextCursors: typeof cursorInfo = null;
        if (cursors && series.length > 0) {
            const [first, second] = [...cursorAt].sort((a, b) => a - b);
            const seconds = (share: number) => time.start + share * (time.end - time.start);
            g.strokeStyle = style.text;
            g.lineWidth = 1;
            g.beginPath();
            for (const share of cursorAt) {
                const x = Math.round(left + share * span) + 0.5;
                g.moveTo(x, 0);
                g.lineTo(x, bottom);
            }
            g.stroke();
            const valueAt = (s: PlotSeries, at: number) => {
                const point = nearestPoint(s.data, at);
                return point && point.timestamp >= fromMs && point.timestamp <= toMs ? point.value : Number.NaN;
            };
            nextCursors = {
                xs: cursorAt.map((share) => Math.round(left + share * span)),
                bottom: Math.round(bottom),
                span: formatCursorSpan(seconds(second) - seconds(first)),
                values: rows.flatMap((row) =>
                    row.series.map((s) => {
                        const difference = valueAt(s, time.zero + seconds(second) * 1000) - valueAt(s, time.zero + seconds(first) * 1000);
                        return {
                            name: s.name,
                            colorVar: s.colorVar,
                            text: Number.isFinite(difference) ? `${formatAxisValue(difference, row.step / 100)} ${s.unit}` : "—"
                        };
                    })
                )
            };
        }
        const nextKey = nextCursors ? JSON.stringify(nextCursors) : "";
        if (nextKey !== cursorKey) {
            cursorKey = nextKey;
            cursorInfo = nextCursors;
        }

        let nextHover: typeof hover = null;
        if (pointer && pointer.x >= left && pointer.x <= right && pointer.y <= bottom && series.length > 0) {
            const seconds = time.start + ((pointer.x - left) / span) * (time.end - time.start);
            const at = time.zero + seconds * 1000;
            g.strokeStyle = style.muted;
            g.lineWidth = 1;
            g.beginPath();
            g.moveTo(Math.round(pointer.x) + 0.5, 0);
            g.lineTo(Math.round(pointer.x) + 0.5, bottom);
            g.stroke();
            const values = rows.flatMap((row) =>
                row.series.map((s) => {
                    const point = nearestPoint(s.data, at);
                    const shown = point && Number.isFinite(point.value) && point.timestamp >= fromMs && point.timestamp <= toMs;
                    if (shown) {
                        g.fillStyle = style.colors.get(s.colorVar) || style.muted;
                        g.beginPath();
                        g.arc(xOf((point.timestamp - time.zero) / 1000), yOf(row, point.value), 3, 0, 2 * Math.PI);
                        g.fill();
                    }
                    return { name: s.name, colorVar: s.colorVar, text: shown ? `${formatAxisValue(point.value, row.step / 100)} ${s.unit}` : "—" };
                })
            );
            const offset = Math.abs(seconds) < 1 ? `${(seconds * 1000).toFixed(1)} ms` : `${seconds.toFixed(3)} s`;
            nextHover = {
                x: Math.round(pointer.x),
                flip: pointer.x > (left + right) / 2,
                time: live ? formatClock(at) : offset.replace("-", "−"),
                values
            };
        }
        if (nextHover || hover) hover = nextHover;
    }

    /** Queues one {@link render} on the next animation frame; a burst of changes draws once. */
    function scheduleRender() {
        if (renderQueued) return;
        renderQueued = true;
        frameHandle = requestAnimationFrame(() => {
            renderQueued = false;
            render();
        });
    }

    /**
     * Starts dragging a trigger tag. The tag keeps the pointer until it is released,
     * and every move reports the level under the pointer (rounded to about 1/200 of the
     * value axis) or the position as a share of the plot width.
     *
     * @param kind - Which tag.
     */
    function drag(kind: "level" | "position") {
        return (event: PointerEvent) => {
            const tag = event.currentTarget as HTMLElement;
            event.preventDefault();
            tag.setPointerCapture(event.pointerId);
            const move = (e: PointerEvent) => {
                const rect = canvas.getBoundingClientRect();
                if (kind === "position") {
                    const share = (e.clientX - rect.left - plotLeft) / Math.max(1, width - plotLeft);
                    onposition?.(Math.min(95, Math.max(0, Math.round(share * 100))));
                    return;
                }
                const row = rows.find((candidate) => candidate.series.some((s) => s.channel === trigger?.channel));
                if (!row) return;
                const share = Math.min(1, Math.max(0, (e.clientY - rect.top - row.top) / (row.bottom - row.top)));
                const quantum = niceStepUp((row.high - row.low) / 200);
                const level = row.high - share * (row.high - row.low);
                onlevel?.(Number((Math.round(level / quantum) * quantum).toFixed(9)));
            };
            const stop = () => {
                tag.removeEventListener("pointermove", move);
                tag.removeEventListener("pointerup", stop);
                tag.removeEventListener("pointercancel", stop);
            };
            tag.addEventListener("pointermove", move);
            tag.addEventListener("pointerup", stop);
            tag.addEventListener("pointercancel", stop);
        };
    }

    /**
     * Starts dragging a cursor handle: it keeps the pointer until released, and the
     * cursor follows it across the plot.
     *
     * @param index - Which cursor, 0 or 1.
     */
    function dragCursor(index: number) {
        return (event: PointerEvent) => {
            const tag = event.currentTarget as HTMLElement;
            event.preventDefault();
            tag.setPointerCapture(event.pointerId);
            const move = (e: PointerEvent) => {
                const rect = canvas.getBoundingClientRect();
                const share = Math.min(1, Math.max(0, (e.clientX - rect.left - plotLeft) / Math.max(1, width - plotLeft)));
                cursorAt = index === 0 ? [share, cursorAt[1]] : [cursorAt[0], share];
            };
            const stop = () => {
                tag.removeEventListener("pointermove", move);
                tag.removeEventListener("pointerup", stop);
                tag.removeEventListener("pointercancel", stop);
            };
            tag.addEventListener("pointermove", move);
            tag.addEventListener("pointerup", stop);
            tag.addEventListener("pointercancel", stop);
        };
    }

    /**
     * Sizes the canvas and redraws whenever its box changes (layout, stacked rows, the
     * camera column) or the window resizes, which also covers a zoom changing the
     * device pixel ratio.
     */
    onMount(() => {
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(wrap);
        window.addEventListener("resize", resize);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", resize);
            cancelAnimationFrame(frameHandle);
        };
    });

    // Another set of traces, layout, axis kind or reset key: the live autoscale fits afresh.
    $effect(() => {
        seriesKey; stacked; live; resetKey;
        sticky.clear();
        scheduleRender();
    });

    // Redraw when the data or anything drawn changes.
    $effect(() => {
        series; axis; trigger; cursors; cursorAt;
        scheduleRender();
    });
</script>

<!--
@component
The plot of the live plot page, drawn on one `<canvas>`: every shown channel on one
value axis (overlay), or one row per channel under a shared time axis (`stacked`). It
does no NATS I/O; the page passes the samples in.

- `series`: the traces (`PlotSeries`: channel, name, unit, colour variable, samples,
  manual Y limits or `null` for autoscale). In overlay the first trace's limits apply.
- `axis`: `{ kind: 'live', windowSec }` shows the last `windowSec` seconds with the
  newest sample of any trace at the right edge (sample time, not the browser clock);
  `{ kind: 'capture', triggerTime, preWindowSec, postWindowSec }` shows a capture with
  0 at the trigger.
- `trigger`: `{ channel, level, position }` draws a dashed line at the level on the
  source channel's axis with a tag at the right edge, and a vertical line with a `T` tag
  at `position` % of the width. Dragging a tag calls `onlevel` or `onposition`; the
  page's number inputs stay the source of truth. A `level` of `null` leaves the level
  line out.
- `cursors`: shows two vertical time cursors with handles `1` and `2` to drag, and
  under the plot the time between them, its frequency and each trace's change in value
  from the left cursor to the right one. They keep their place on the time axis, so on
  a capture they stay on the same samples.
- `resetKey`: any value; a change makes the live autoscale fit afresh.

Redraws are batched to one per animation frame. Each trace is cut to the window by
binary search and reduced to a min/max pair per pixel column, so spikes stay visible
at any sample rate. The line breaks at every `NaN` (missing sample or stream gap) and
is clipped to its row. Autoscale fits the data in view with a tenth of its span to
spare on each side; for live data it widens at once and narrows only when the signal
needs under 70 % of the axis. Value ticks are on round 1/2/5 steps inside the range,
their number set by the row height, and time ticks by the plot width. Moving the pointer over the plot shows a line through all rows, a
dot on each trace and a readout with the time and each channel's value.
-->
<div>
<div
    bind:this={wrap}
    class="relative w-full select-none"
    style:height="{plotHeight}px"
    role="presentation"
    onpointermove={(event) => {
        const rect = canvas.getBoundingClientRect();
        pointer = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        scheduleRender();
    }}
    onpointerleave={() => {
        pointer = null;
        scheduleRender();
    }}
>
    <canvas
        bind:this={canvas}
        class="absolute inset-0 block h-full w-full"
        aria-label={series.map((s) => s.name).join(", ")}
    ></canvas>
    <span bind:this={probe} class="hidden font-mono text-primary"></span>
    {#if marks && trigger}
        {#if marks.levelY !== null}
            <button
                type="button"
                tabindex="-1"
                aria-hidden="true"
                data-drag="level"
                class="num absolute right-0 -translate-y-1/2 cursor-ns-resize touch-none rounded-l bg-primary px-1.5 py-0.5 text-[11px] font-medium text-primary-content"
                style:top="{marks.levelY}px"
                onpointerdown={drag("level")}
            >{marks.levelText}</button>
        {/if}
        <button
            type="button"
            tabindex="-1"
            aria-hidden="true"
            data-drag="position"
            class="num absolute top-0 -translate-x-1/2 cursor-ew-resize touch-none rounded-b bg-primary px-1.5 py-0.5 text-[11px] font-medium text-primary-content"
            style:left="{marks.positionX}px"
            onpointerdown={drag("position")}
        >T</button>
    {/if}
    {#if cursorInfo}
        {#each cursorInfo.xs as x, index}
            <button
                type="button"
                tabindex="-1"
                aria-hidden="true"
                data-cursor={index}
                class="num absolute -translate-x-1/2 -translate-y-full cursor-ew-resize touch-none rounded-t bg-base-content px-1.5 py-0.5 text-[11px] font-medium text-base-300"
                style:left="{x}px"
                style:top="{cursorInfo.bottom}px"
                onpointerdown={dragCursor(index)}
            >{index + 1}</button>
        {/each}
    {/if}
    {#if hover}
        <div
            class="num pointer-events-none absolute top-6 z-10 rounded-lg border border-edge bg-base-300 px-2.5 py-1.5 text-xs text-base-content"
            class:-translate-x-full={hover.flip}
            style:left="{hover.x + (hover.flip ? -10 : 10)}px"
        >
            <div class="text-muted">{hover.time}</div>
            {#each hover.values as value}
                <div class="flex items-center gap-2 whitespace-nowrap">
                    <span class="h-2 w-2 rounded-full" style:background="var({value.colorVar})"></span>
                    <span class="flex-1">{value.name}</span>
                    <span>{value.text}</span>
                </div>
            {/each}
        </div>
    {/if}
</div>
{#if cursorInfo}
    <div id="cursor-readout" class="num flex flex-wrap items-center gap-x-4 gap-y-1 pb-1 pt-2 text-xs" role="status">
        <span>{cursorInfo.span}</span>
        {#each cursorInfo.values as value}
            <span class="flex items-center gap-1.5 whitespace-nowrap">
                <span class="h-2 w-2 rounded-full" style:background="var({value.colorVar})"></span>Δ {value.text}
            </span>
        {/each}
    </div>
{/if}
</div>
