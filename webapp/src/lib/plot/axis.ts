/**
 * Pure helpers for the plot page's axis inputs.
 *
 * Pure TypeScript with no Svelte dependency, so it is unit tested directly.
 *
 * @module
 */

/** Manual limits of a value axis. */
export interface YRange {
    /** Lower limit. */
    min: number;
    /** Upper limit, above `min`. */
    max: number;
}

/**
 * Reads a number typed into an `<input type="number">`.
 *
 * Unlike `parseFloat(v) || fallback`, 0 is a valid value.
 *
 * @param text - Input text.
 * @returns The number, or `null` when the text is blank or not a finite number.
 */
export function parseFiniteInput(text: string): number | null {
    const trimmed = text.trim();
    if (trimmed === "") return null;
    const value = Number(trimmed);
    return Number.isFinite(value) ? value : null;
}

/**
 * Applies a typed Y limit to a range.
 *
 * Any finite number is accepted, including 0, as long as the minimum stays below the
 * maximum.
 *
 * @param current - Range in use.
 * @param field - Limit being edited.
 * @param text - Text typed in the input.
 * @returns The new range, or `null` when the text is rejected; the caller then keeps
 *   `current` and shows its value in the input again.
 */
export function applyYLimitInput(current: YRange, field: keyof YRange, text: string): YRange | null {
    const value = parseFiniteInput(text);
    if (value === null) return null;
    const next = { ...current, [field]: value };
    return next.min < next.max ? next : null;
}

/**
 * Picks the manual Y limits used when autoscale is turned off, from the range the plot
 * showed last, so the plot does not jump.
 *
 * The edges are rounded outward to two significant digits beyond the span's order of
 * magnitude (at most six decimals), so the range still covers what was shown and the
 * inputs show short numbers.
 *
 * @param shown - Y range of the last drawn frame, or `null` when nothing was drawn.
 * @param current - Limits in use; kept when there is no usable range.
 * @returns The new range, with `min < max`.
 *
 * @example
 * ```ts
 * seedManualYLimits({ low: -2, high: 2 }, { min: -1, max: 1 });              // { min: -2, max: 2 }
 * seedManualYLimits({ low: 0.12345, high: 0.30001 }, { min: -1, max: 1 });   // { min: 0.123, max: 0.301 }
 * ```
 */
export function seedManualYLimits(
    shown: { low: number; high: number } | null,
    current: YRange
): YRange {
    if (!shown || !Number.isFinite(shown.low) || !Number.isFinite(shown.high) || !(shown.low < shown.high)) {
        return current;
    }
    const span = shown.high - shown.low;
    const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(span)) + 2));
    const factor = Math.pow(10, decimals);
    // Round away from the range, but ignore floating point noise just past a step.
    const min = Number((Math.floor(shown.low * factor + 1e-9) / factor).toFixed(decimals));
    const max = Number((Math.ceil(shown.high * factor - 1e-9) / factor).toFixed(decimals));
    return min < max ? { min, max } : current;
}
