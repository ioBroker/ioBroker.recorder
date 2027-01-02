import { I18n } from '@iobroker/gui-components';

import type { DayKind } from '../api';
import { formatDuration, formatNumber, formatSigned, formatSignedPercent } from '../format';

/** How the values of a comparison are written */
export interface Unit {
    /** A value with its unit */
    format: (value: number) => string;
    /** The difference of two values: "+2.5 kWh (+12 %)" */
    difference: (now: number, before: number) => string;
    /** The values of the axis are the ones of the data divided by this: seconds are shown as hours */
    scale: number;
    /** A value of the axis */
    axis: (value: number) => string;
}

/** Digits after the decimal point that matter; the same for all values of a page, so that they can be compared */
function digitsOf(biggest: number): number {
    return biggest < 10 ? 2 : biggest < 1000 ? 1 : 0;
}

/** The change relative to the value before, or `null` if that says nothing */
export function shareOf(now: number, before: number): number | null {
    const share = (now - before) / Math.abs(before);
    return before && Math.abs(share) < 10 ? share : null;
}

/**
 * @param kind what the values are; the ones of a duration are seconds
 * @param unit unit of the datapoint
 * @param biggest the highest absolute value of the chart: it decides on the digits and on the unit of the time axis
 */
export function unitOf(kind: DayKind, unit: string | null, biggest: number): Unit {
    const withShare = (text: string, now: number, before: number): string => {
        const share = shareOf(now, before);
        return share === null || now === before ? text : `${text} (${formatSignedPercent(share)})`;
    };
    if (kind === 'duration') {
        const inHours = biggest >= 2 * 3600;
        // 63 h of light, not 2 days and 15 h
        const format = (seconds: number): string =>
            seconds < 48 * 3600 ? formatDuration(seconds * 1000) : `${formatNumber(seconds / 3600, 0)} ${I18n.t('h')}`;
        return {
            format,
            difference: (now, before) => {
                const sign = now > before ? '+' : now < before ? '-' : '';
                return withShare(`${sign}${format(Math.abs(now - before))}`, now, before);
            },
            scale: inHours ? 3600 : 60,
            axis: value => `${formatNumber(value, 1)} ${I18n.t(inHours ? 'h' : 'min')}`,
        };
    }
    const suffix = unit ? ` ${unit}` : '';
    const digits = digitsOf(biggest);
    return {
        format: value => `${formatNumber(value, digits, digits)}${suffix}`,
        difference: (now, before) => {
            const text = `${formatSigned(now - before, digits)}${suffix}`;
            // 20 °C are not twice as warm as 10 °C
            return kind === 'level' ? text : withShare(text, now, before);
        },
        scale: 1,
        axis: value => `${formatNumber(value, 6)}${suffix}`,
    };
}
