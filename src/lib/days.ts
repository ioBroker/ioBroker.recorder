/*
 * Daily statistics of every recorded datapoint (table `stat_day`), for the comparison with the years before: the hourly
 * ones are only kept as long as the anomaly detection reads them. A day is condensed from its hours after it is over, and
 * always before these hours are deleted.
 */
import type { StoredStatHour } from './stats';
import type { Storage } from './storage';

const HOUR = 3_600_000;
/** Hours are read and deleted in steps, with a pause after each */
const STEP = 6 * HOUR;

/** The daily statistics are kept this long */
export const DAY_STATISTICS_YEARS = 10;

/** One row of `stat_day` */
export interface StatDayRow {
    /** The day of the local calendar, see `dayKey` */
    day: number;
    dp: number;
    min: number | null;
    max: number | null;
    /** Mean of the hours */
    avg: number | null;
    /** The value at the end of the day, e.g. the reading of a counter */
    last: number | null;
    /** Seconds in an active state (value > 0: on, open, motion) */
    onSec: number;
    /** Changes of value */
    changes: number;
    /** Hours with statistics: less than 24 if the datapoint was not recorded all day */
    hours: number;
}

/** The day of the local calendar as a number: 20270102. The same day one year before is 10000 less */
export function dayKey(ts: number): number {
    const date = new Date(ts);
    return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

/**
 * Local midnight of a day.
 *
 * @param day see `dayKey`
 * @param offset days to add
 */
export function dayStart(day: number, offset = 0): number {
    return new Date(Math.floor(day / 10_000), (Math.floor(day / 100) % 100) - 1, (day % 100) + offset).getTime();
}

/** Condenses the hours of one day, added in the order of time */
export class DayBuilder {
    private readonly days = new Map<number, StatDayRow>();
    /** Hours with a mean */
    private readonly means = new Map<number, number>();

    public constructor(private readonly day: number) {}

    public add({ dp, min, max, avg, last, onSec, changes }: StoredStatHour): void {
        let row = this.days.get(dp);
        if (!row) {
            row = { day: this.day, dp, min: null, max: null, avg: null, last: null, onSec: 0, changes: 0, hours: 0 };
            this.days.set(dp, row);
        }
        if (min !== null) {
            row.min = row.min === null ? min : Math.min(row.min, min);
        }
        if (max !== null) {
            row.max = row.max === null ? max : Math.max(row.max, max);
        }
        if (avg !== null) {
            const n = (this.means.get(dp) ?? 0) + 1;
            this.means.set(dp, n);
            row.avg = (row.avg ?? 0) + (avg - (row.avg ?? 0)) / n;
        }
        row.last = last ?? row.last;
        row.onSec += onSec;
        row.changes += changes;
        row.hours++;
    }

    public rows(): StatDayRow[] {
        return [...this.days.values()];
    }
}

/**
 * Condenses all days that are over and have more hours than their daily statistics know: new ones, and the ones whose
 * hours came later (from the recording, or from the other host of a redundant pair).
 *
 * @param storage the storage
 * @param now now
 * @param pause called after every step: gives the event loop a chance
 * @param aborted true if the instance stops; checked after every pause
 * @returns number of the condensed days, `null` if aborted
 */
export async function condenseDays(
    storage: Storage,
    now: number,
    pause: () => Promise<void>,
    aborted: () => boolean,
): Promise<number | null> {
    const today = dayStart(dayKey(now));
    let condensed = 0;
    let hour = storage.nextStatHour(0);
    while (hour !== null && hour < today) {
        const day = dayKey(hour);
        const end = dayStart(day, 1);
        if (storage.countStatHours(dayStart(day), end) > storage.countDayHours(day)) {
            const builder = new DayBuilder(day);
            for (let from = dayStart(day); from < end; from += STEP) {
                for (const row of storage.readStatHourRange(from, Math.min(from + STEP, end))) {
                    builder.add(row);
                }
                await pause();
                if (aborted()) {
                    return null;
                }
            }
            storage.writeStatDays(builder.rows());
            condensed++;
        }
        await pause();
        if (aborted()) {
            return null;
        }
        hour = storage.nextStatHour(end);
    }
    return condensed;
}

/**
 * Deletes the hourly statistics of whole days. Only after `condenseDays`!
 *
 * @param storage the storage
 * @param before the day of this time is the first one that is kept
 * @param pause called after every step
 * @param aborted true if the instance stops
 * @returns number of deleted rows, `null` if aborted
 */
export async function trimHours(
    storage: Storage,
    before: number,
    pause: () => Promise<void>,
    aborted: () => boolean,
): Promise<number | null> {
    const end = dayStart(dayKey(before));
    let deleted = 0;
    let hour = storage.nextStatHour(0);
    while (hour !== null && hour < end) {
        deleted += storage.deleteStatHours(Math.min(hour + STEP, end));
        await pause();
        if (aborted()) {
            return null;
        }
        hour = storage.nextStatHour(0);
    }
    return deleted;
}
