/**
 * The plot page's settings as URL query parameters, so a link opens the same screen.
 *
 * | Parameter | Meaning | Values |
 * |---|---|---|
 * | `ch` | shown channels | channel numbers, comma separated |
 * | `mode` | plot mode | `run`, `normal`, `single` |
 * | `win` | time window, seconds | one of `WINDOW_PRESETS_SEC` |
 * | `src` | trigger source | a channel number |
 * | `edge` | trigger edge | `rising`, `falling` |
 * | `level` | trigger level, in the source's unit | a number |
 * | `pos` | trigger position, % of the window | 0 to 95 |
 * | `layout` | rows of the plot | `overlay`, `stacked` |
 * | `q` | what geophones show | `velocity`, `deflection` |
 *
 * Other parameters (the page's `key`) are left alone.
 *
 * @module
 */
import { parseFiniteInput } from './axis';
import { WINDOW_PRESETS_SEC, windowSupported, type ChannelPlotMode } from './channel';
import type { Quantity } from './quantity';
import type { TriggerSettings } from './trigger';

/** The settings mirrored into the URL. */
export interface PlotUrlState {
    /** Shown channels, in rail order. */
    channels: number[];
    mode: ChannelPlotMode;
    /** Time window, seconds. */
    windowSec: number;
    /** Trigger source; `null` when no channel is shown. */
    source: number | null;
    edge: TriggerSettings['type'];
    /** Trigger level, in the source's unit. */
    level: number;
    /** Trigger position, % of the window before the trigger. */
    position: number;
    /** Stacked rows chosen (not forced by mixed units). */
    stacked: boolean;
    quantity: Quantity;
}

/**
 * Settings read back from a URL by {@link decodePlotState}: any subset, and a source
 * is always a channel (an absent `src` is left out, never `null`).
 */
export type DecodedPlotState = Partial<Omit<PlotUrlState, 'source'>> & { source?: number };

/** What a config allows, for {@link decodePlotState}. */
export interface PlotUrlLimits {
    /** Channels the config enables. */
    enabled: readonly number[];
    /** Most channels plotted at once. */
    maxChannels: number;
    /** Sample rate of the plotted data (`viewRateHz` of the configured rate), which decides the windows on offer. */
    scanRateHz: number;
}

const MODES: Record<string, ChannelPlotMode> = { run: 'free_run', normal: 'trigger_normal', single: 'trigger_single' };
const MODE_NAMES = Object.fromEntries(Object.entries(MODES).map(([name, mode]) => [mode, name]));

/** Parses a whole number of at least 0, or `null`. */
const wholeNumber = (text: string): number | null => (/^\d{1,6}$/.test(text) ? Number(text) : null);

/**
 * Writes the settings into query parameters.
 *
 * @param state - The page's settings.
 * @param params - Parameters to start from; they are not changed.
 * @returns New parameters: those of `params`, with the ones of this module set.
 */
export function encodePlotState(state: PlotUrlState, params: URLSearchParams = new URLSearchParams()): URLSearchParams {
    const next = new URLSearchParams(params);
    next.set('ch', state.channels.join(','));
    next.set('mode', MODE_NAMES[state.mode]);
    next.set('win', String(state.windowSec));
    if (state.source === null) next.delete('src');
    else next.set('src', String(state.source));
    next.set('edge', state.edge);
    next.set('level', String(state.level));
    next.set('pos', String(state.position));
    next.set('layout', state.stacked ? 'stacked' : 'overlay');
    next.set('q', state.quantity);
    return next;
}

/**
 * Reads settings back from query parameters. A parameter that is missing, malformed
 * or not possible with the config is left out of the result, so the page keeps its
 * default for it; the others still apply.
 *
 * - `ch`: enabled channels only, each once, at most `maxChannels`; left out when none remains.
 * - `win`: a preset the scan rate supports.
 * - `src`: one of the channels of `ch`, or any enabled channel when `ch` is left out.
 * - `pos`: a whole number from 0 to 95.
 *
 * @param params - The URL's query parameters.
 * @param limits - What the config allows.
 * @returns The valid settings.
 */
export function decodePlotState(params: URLSearchParams, limits: PlotUrlLimits): DecodedPlotState {
    const state: DecodedPlotState = {};

    const channels: number[] = [];
    for (const part of (params.get('ch') ?? '').split(',')) {
        const channel = wholeNumber(part.trim());
        if (channel === null || !limits.enabled.includes(channel) || channels.includes(channel)) continue;
        if (channels.length < limits.maxChannels) channels.push(channel);
    }
    if (channels.length > 0) state.channels = channels.sort((a, b) => a - b);

    const mode = MODES[params.get('mode') ?? ''];
    if (mode) state.mode = mode;

    const windowSec = Number(params.get('win') ?? '');
    if ((WINDOW_PRESETS_SEC as readonly number[]).includes(windowSec) && windowSupported(limits.scanRateHz, windowSec)) {
        state.windowSec = windowSec;
    }

    const source = wholeNumber(params.get('src') ?? '');
    if (source !== null && (state.channels ?? limits.enabled).includes(source)) state.source = source;

    const edge = params.get('edge');
    if (edge === 'rising' || edge === 'falling') state.edge = edge;

    const level = parseFiniteInput(params.get('level') ?? '');
    if (level !== null) state.level = level;

    const position = wholeNumber(params.get('pos') ?? '');
    if (position !== null && position <= 95) state.position = position;

    const layout = params.get('layout');
    if (layout === 'stacked' || layout === 'overlay') state.stacked = layout === 'stacked';

    const quantity = params.get('q');
    if (quantity === 'velocity' || quantity === 'deflection') state.quantity = quantity;

    return state;
}
