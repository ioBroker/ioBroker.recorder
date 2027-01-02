/*
 * The comparison of a week, a month or a year with another one. Pure and without modules of Node.js: the admin tab
 * (`src-tab`) uses it in the browser.
 *
 * Days are texts of the local calendar ("2026-12-25"). The arithmetic runs in UTC, so neither a time zone nor the
 * daylight saving time matters.
 */
import type { DayKind, DayValue } from './data-types';

export type PeriodUnit = 'week' | 'month' | 'year';
/** The same period one year before, or the week or month directly before */
export type CompareWith = 'year' | 'previous';

/** Both days are included */
export interface Period {
    start: string;
    end: string;
}

/** The sum (counter, duration) or the mean (level) of some days */
export interface Amount {
    value: number;
    /** Days with a value */
    days: number;
    /** Only level */
    min: number | null;
    max: number | null;
    /** Hours with statistics */
    hours: number;
    /** A rise covers several days: there are days without values before */
    gap: boolean;
}

/** A day of a week or a month, or a month of a year */
export interface Slot {
    /** In the chosen period; `null`: the other period has more days (the 31st) */
    current: Period | null;
    other: Period | null;
    now: Amount | null;
    before: Amount | null;
    /** A month of which one of the years has only a part: only the days both have are counted */
    partial: boolean;
}

export interface Comparison {
    slots: Slot[];
    /** All days of the chosen period */
    now: Amount | null;
    /** All days of the other period */
    before: Amount | null;
    /** Only the days that both periods have: the fair comparison */
    both: { now: Amount; before: Amount } | null;
}

const DAY = 86_400_000;

function toTime(day: string): number {
    return Date.parse(`${day}T00:00:00Z`);
}

function toDay(time: number): string {
    return new Date(time).toISOString().slice(0, 10);
}

/** Month 0 to 11, also outside of the year; the day 0 is the last one of the month before */
function dateOf(year: number, month: number, day: number): string {
    return toDay(Date.UTC(year, month, day));
}

function partsOf(day: string): { year: number; month: number } {
    return { year: Number(day.slice(0, 4)), month: Number(day.slice(5, 7)) - 1 };
}

export function addDays(day: string, count: number): string {
    return toDay(toTime(day) + count * DAY);
}

/** Number of days of a period */
export function daysOf(period: Period): number {
    return Math.round((toTime(period.end) - toTime(period.start)) / DAY) + 1;
}

/** The week (Monday to Sunday), the month or the year of a day */
export function periodOf(unit: PeriodUnit, day: string): Period {
    const { year, month } = partsOf(day);
    if (unit === 'week') {
        const start = addDays(day, -((new Date(toTime(day)).getUTCDay() + 6) % 7));
        return { start, end: addDays(start, 6) };
    }
    return unit === 'month'
        ? { start: dateOf(year, month, 1), end: dateOf(year, month + 1, 0) }
        : { start: dateOf(year, 0, 1), end: dateOf(year, 11, 31) };
}

/** The period `count` weeks, months or years later */
export function shiftPeriod(unit: PeriodUnit, period: Period, count: number): Period {
    if (unit === 'week') {
        return periodOf(unit, addDays(period.start, 7 * count));
    }
    const { year, month } = partsOf(period.start);
    return periodOf(unit, unit === 'month' ? dateOf(year, month + count, 1) : dateOf(year + count, 0, 1));
}

/** The period to compare with. A week is compared with the one 52 weeks before: the same days of the week */
export function otherPeriod(unit: PeriodUnit, period: Period, compareWith: CompareWith): Period {
    if (unit === 'year' || compareWith === 'previous') {
        return shiftPeriod(unit, period, -1);
    }
    return shiftPeriod(unit, period, unit === 'week' ? -52 : -12);
}

function amountOf(kind: DayKind, days: DayValue[]): Amount | null {
    const amount: Amount = { value: 0, days: 0, min: null, max: null, hours: 0, gap: false };
    for (const day of days) {
        const value = kind === 'counter' ? day.use : kind === 'duration' ? day.on : day.avg;
        if (value === null || !day.hours) {
            continue;
        }
        amount.days++;
        amount.hours += day.hours;
        if (kind === 'level') {
            // the mean of all hours
            amount.value += ((value - amount.value) * day.hours) / amount.hours;
            if (day.min !== null) {
                amount.min = Math.min(amount.min ?? day.min, day.min);
            }
            if (day.max !== null) {
                amount.max = Math.max(amount.max ?? day.max, day.max);
            }
        } else {
            amount.value += value;
            amount.gap ||= kind === 'counter' && !!day.gap;
        }
    }
    return amount.days ? amount : null;
}

/**
 * Compares a period with another one.
 *
 * @param unit week, month or year
 * @param kind what counts of a day: mean, rise or time
 * @param period the chosen period
 * @param other the period to compare with, see `otherPeriod`
 * @param values days of both periods, in any order; more days do not matter
 */
export function compareDays(
    unit: PeriodUnit,
    kind: DayKind,
    period: Period,
    other: Period,
    values: DayValue[],
): Comparison {
    const byDay = new Map(values.map(value => [value.day, value]));
    const has = (day: DayValue | undefined): day is DayValue => !!day && amountOf(kind, [day]) !== null;
    const inPeriod = ({ start, end }: Period): DayValue[] => {
        const days: DayValue[] = [];
        for (let day = start; day <= end; day = addDays(day, 1)) {
            const value = byDay.get(day);
            if (has(value)) {
                days.push(value);
            }
        }
        return days;
    };

    const now = inPeriod(period);
    const before = inPeriod(other);
    /** The day of the other period a day is compared with; the 29th of February or the 31st may have none */
    const partnerOf = (day: string): string => {
        const partner =
            unit === 'year'
                ? `${other.start.slice(0, 4)}${day.slice(4)}`
                : addDays(other.start, daysOf({ start: period.start, end: day }) - 1);
        return partner > other.end ? '' : partner;
    };
    // a rise over several days cannot be compared with the one of a single day
    const isSingle = (day: DayValue): boolean => kind !== 'counter' || !day.gap;
    const pairs: [DayValue, DayValue][] = [];
    for (const day of now) {
        const partner = byDay.get(partnerOf(day.day));
        if (has(partner) && isSingle(day) && isSingle(partner)) {
            pairs.push([day, partner]);
        }
    }

    const slots: Slot[] = [];
    if (unit === 'year') {
        for (let month = 0; month < 12; month++) {
            const current = periodOf('month', dateOf(partsOf(period.start).year, month, 1));
            const old = periodOf('month', dateOf(partsOf(other.start).year, month, 1));
            const of = (days: DayValue[], { start, end }: Period): DayValue[] =>
                days.filter(({ day }) => day >= start && day <= end);
            let mine = of(now, current);
            let theirs = of(before, old);
            const common = pairs.filter(([{ day }]) => day >= current.start && day <= current.end);
            // one day makes no difference, e.g. the 29th of February
            const partial = !!common.length && mine.length + theirs.length - 2 * common.length > 1;
            if (partial) {
                mine = common.map(([day]) => day);
                theirs = common.map(([, day]) => day);
            }
            slots.push({
                current,
                other: old,
                now: amountOf(kind, mine),
                before: amountOf(kind, theirs),
                partial,
            });
        }
    } else {
        const count = Math.max(daysOf(period), daysOf(other));
        const slotDay = ({ start, end }: Period, i: number): Period | null => {
            const day = addDays(start, i);
            return day > end ? null : { start: day, end: day };
        };
        const amount = (day: Period | null): Amount | null => {
            const value = day && byDay.get(day.start);
            return value ? amountOf(kind, [value]) : null;
        };
        for (let i = 0; i < count; i++) {
            const current = slotDay(period, i);
            const old = slotDay(other, i);
            slots.push({ current, other: old, now: amount(current), before: amount(old), partial: false });
        }
    }

    const bothNow = amountOf(
        kind,
        pairs.map(([day]) => day),
    );
    const bothBefore = amountOf(
        kind,
        pairs.map(([, day]) => day),
    );
    return {
        slots,
        now: amountOf(kind, now),
        before: amountOf(kind, before),
        both: bothNow && bothBefore ? { now: bothNow, before: bothBefore } : null,
    };
}
