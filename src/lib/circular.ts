/*
 * Values on a circle: a compass direction (0..360°) or a longitude (-180..180°). 350° and 10° are 20° apart, and their
 * mean is 0°, not 180°. Means, minima and maxima are computed on the unwrapped values (every step the short way round,
 * 350 → 10 is 350 → 370) and then brought back onto the circle.
 */

/** A circle: values from `low` (included) to `low + period` (excluded) */
export interface Circle {
    low: number;
    period: number;
}

/** A compass direction: 0..360° */
export const DEGREES: Circle = { low: 0, period: 360 };
/** A longitude: -180..180° */
export const LONGITUDE: Circle = { low: -180, period: 360 };

const DEGREE_UNIT = /^(°|deg|degrees?)$/i;
/** Directions: of the wind, over ground, of the autopilot ...; `value.nautical.course` */
const DIRECTION_ROLE = /^value\.(direction|nautical)(\.|$)/;
const LONGITUDE_ROLE = /^value\.(gps\.)?longitude$/;

/**
 * The circle of a datapoint, `null` for an ordinary number. A direction needs the unit °: `value.direction` is also the
 * direction of a motor (up, down, stop).
 *
 * @param role the role
 * @param unit the unit
 */
export function circleOf(role: string | null | undefined, unit: string | null | undefined): Circle | null {
    if (!role) {
        return null;
    }
    if (LONGITUDE_ROLE.test(role)) {
        return LONGITUDE;
    }
    if (DIRECTION_ROLE.test(role) && DEGREE_UNIT.test((unit || '').trim())) {
        return DEGREES;
    }
    return null;
}

/** The value on the circle: 370 → 10, -10 → 350 (directions), 190 → -170 (longitude) */
export function normalize(value: number, circle: Circle): number {
    const v = (value - circle.low) % circle.period;
    return (v < 0 ? v + circle.period : v) + circle.low;
}

/** The short way from `from` to `to`: 350 → 10 is +20, 10 → 350 is -20 */
export function shortDelta(from: number, to: number, circle: Circle): number {
    const half = circle.period / 2;
    const d = (to - from) % circle.period;
    if (d >= half) {
        return d - circle.period;
    }
    if (d < -half) {
        return d + circle.period;
    }
    return d;
}

/**
 * The minimum and maximum of unwrapped values, back on the circle. The maximum may be smaller than the minimum: the
 * values lay on the arc from the minimum over `low` to the maximum (350 ... 10). A whole turn or more gives the
 * whole circle.
 *
 * @param min the smallest unwrapped value
 * @param max the largest unwrapped value
 * @param circle the circle
 */
export function circularRange(min: number, max: number, circle: Circle): { min: number; max: number } {
    if (max - min >= circle.period) {
        return { min: circle.low, max: circle.low + circle.period };
    }
    return { min: normalize(min, circle), max: normalize(max, circle) };
}

/** Numeric `getHistory` methods whose result is a value of the datapoint, i.e. a point on its circle */
export const CIRCULAR_METHODS = new Set<string>(['average', 'min', 'max', 'minmax', 'percentile', 'quantile']);

/**
 * Unwraps the values of a time series in place: every step goes the short way round, so a plain mean, minimum or
 * percentile of the series is right. `null` values are kept and do not break the chain.
 *
 * @param entries the entries, sorted by time
 * @param circle the circle
 */
export function unwrapEntries(entries: { val: unknown }[], circle: Circle): void {
    let lastRaw: number | null = null;
    let lastUnwrapped = 0;
    for (const entry of entries) {
        if (typeof entry.val !== 'number' || !Number.isFinite(entry.val)) {
            continue;
        }
        const raw = entry.val;
        lastUnwrapped = lastRaw === null ? raw : lastUnwrapped + shortDelta(lastRaw, raw, circle);
        lastRaw = raw;
        entry.val = lastUnwrapped;
    }
}

/**
 * Brings the numeric values of aggregated entries back onto the circle, in place.
 *
 * @param entries the entries
 * @param circle the circle
 */
export function normalizeEntries(entries: { val: unknown }[], circle: Circle): void {
    for (const entry of entries) {
        if (typeof entry.val === 'number' && Number.isFinite(entry.val)) {
            entry.val = normalize(entry.val, circle);
        }
    }
}
