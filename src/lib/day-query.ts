/*
 * The daily values of one datapoint (`getDailyValues`), for the comparison of a week, a month or a year with another one.
 * They come from the daily statistics. A day that is over but not condensed yet (until 03:30, or right after an update) is
 * computed from its hours.
 */
import type { DailyValuesAnswer, DailyValuesRequest, DayKind, DayValue } from './data-types';
import { DayBuilder, dayKey, dayStart, type StatDayRow } from './days';
import { optionalTime } from './history';
import { storageTypeName } from './raw';
import type { Storage } from './storage';
import type { DpInfo } from './types';

/** Days of the answer without `start` */
const DEFAULT_DAYS = 30;
/** A reading is looked for at most this many days before the first requested day */
const LOOK_BACK_DAYS = 366;
/** The course of the last days tells whether a datapoint is a counter */
const SAMPLE_DAYS = 60;
/** A counter that is corrected now and then still is one */
const MAX_FALLING = 0.1;

const COUNTER_UNIT = /^([kmg]?wh|m³|m3|l|ft³|ft3|gal)$/i;
const COUNTER_ROLE = /energy|consumption/i;
/** Numbers of these categories are steps (a dimmer, 0 closed / 1 tilted / 2 open): what counts is how long */
const DURATION_CATEGORIES = ['light', 'windowsDoors', 'motion', 'security'];

/** 20261225 as "2026-12-25" */
export function dayText(day: number): string {
    return String(day).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
}

/** A day of a request: "2026-12-25", or a time of that day */
function parseDay(value: unknown, name: string): number | undefined {
    const match = typeof value === 'string' ? /^\s*(\d{4})-(\d\d)-(\d\d)\s*$/.exec(value) : null;
    if (match) {
        // also a day that does not exist gives one: "2026-02-31" is the 3rd of March
        return dayKey(dayStart(Number(match[1]) * 10_000 + Number(match[2]) * 100 + Number(match[3])));
    }
    const ts = optionalTime(value, name);
    return ts === undefined ? undefined : dayKey(ts);
}

function addDays(day: number, count: number): number {
    return dayKey(dayStart(day, count));
}

/** Reads the days of one datapoint */
class DayReader {
    private readonly days = new Map<number, StatDayRow | null>();
    /** The first day with hourly statistics */
    private readonly firstHours: number;

    public constructor(
        private readonly storage: Storage,
        private readonly dp: number,
    ) {
        const hour = storage.nextStatHour(0);
        this.firstHours = hour === null ? Infinity : dayKey(hour);
    }

    public get(day: number): StatDayRow | null {
        let row = this.days.get(day);
        if (row === undefined) {
            row = this.storage.readStatDay(this.dp, day) ?? (day >= this.firstHours ? this.fromHours(day) : null);
            this.days.set(day, row);
        }
        return row;
    }

    private fromHours(day: number): StatDayRow | null {
        const builder = new DayBuilder(day);
        const end = dayStart(day, 1);
        // the hours of all datapoints lie together: only the ones of this datapoint are read
        for (let hour = this.storage.nextStatHour(dayStart(day)); hour !== null && hour < end;) {
            const row = this.storage.readStatHour(this.dp, hour);
            if (row) {
                builder.add(row);
            }
            hour = this.storage.nextStatHour(hour + 1);
        }
        return builder.rows()[0] ?? null;
    }
}

/** Did the reading start anew on this day? */
function startsAnew(before: number, row: StatDayRow): boolean {
    return row.min !== null && row.min < before / 2;
}

/**
 * How much a reading rose on a day.
 *
 * @param before the reading at the end of the day before
 * @param row the day
 * @param daily the reading starts anew every day ("energy today")
 */
export function riseOf(before: number | null, row: StatDayRow, daily: boolean): number | null {
    const { min, max, last } = row;
    if (min === null || max === null || last === null) {
        return null;
    }
    if (before === null) {
        return last - min;
    }
    // some devices report 0 after a restart, until they have the reading again: then the last value goes on as before
    if (startsAnew(before, row) && (daily || last < before)) {
        return (last === max ? 0 : Math.max(0, max - before)) + last - min;
    }
    return last - before;
}

/** What the last days tell about a datapoint */
function courseOf(reader: DayReader, last: number): { daily: boolean; falling: number } {
    let before: number | null = null;
    let days = 0;
    // after a day with 0 nobody can see whether the reading started anew
    let above0 = 0;
    let anew = 0;
    let falls = 0;
    for (let i = SAMPLE_DAYS; i >= 0; i--) {
        const row = reader.get(addDays(last, -i));
        if (!row || row.last === null) {
            continue;
        }
        if (before !== null) {
            days++;
            above0 += before > 0 ? 1 : 0;
            if (startsAnew(before, row)) {
                anew++;
            } else if (row.last < before) {
                falls++;
            }
        }
        before = row.last;
    }
    return { daily: anew > above0 / 2, falling: days ? falls / days : 0 };
}

function kindOf(dp: DpInfo, falling: number): DayKind {
    if (dp.type === 'boolean' || DURATION_CATEGORIES.includes(dp.category || '')) {
        return 'duration';
    }
    const counts = COUNTER_UNIT.test(dp.unit || '') || COUNTER_ROLE.test(dp.role || '');
    return counts && falling <= MAX_FALLING ? 'counter' : 'level';
}

/**
 * The daily values of a datapoint.
 *
 * @param storage the storage
 * @param dp the datapoint
 * @param request the days; `id` is the one the caller asked for
 * @param now now
 */
export function readDailyValues(
    storage: Storage,
    dp: DpInfo,
    request: DailyValuesRequest,
    now: number = Date.now(),
): DailyValuesAnswer {
    const started = Date.now();
    const yesterday = addDays(dayKey(now), -1);
    const first = dayKey(dp.firstSeen);
    const end = Math.min(parseDay(request.end, 'end') ?? yesterday, yesterday);
    const start = Math.max(parseDay(request.start, 'start') ?? addDays(end, 1 - DEFAULT_DAYS), first);

    const reader = new DayReader(storage, dp.id);
    const { daily, falling } = courseOf(reader, dp.active ? yesterday : Math.min(dayKey(dp.lastSeen), yesterday));

    // the last reading before the period
    let before: number | null = null;
    let beforeDay = 0;
    for (let i = 1, day = addDays(start, -1); i <= LOOK_BACK_DAYS && day >= first && start <= end; i++) {
        before = reader.get(day)?.last ?? null;
        if (before !== null) {
            beforeDay = day;
            break;
        }
        day = addDays(day, -1);
    }

    const days: DayValue[] = [];
    for (let day = start; day <= end; day = addDays(day, 1)) {
        const row = reader.get(day);
        if (!row) {
            continue;
        }
        const value: DayValue = {
            day: dayText(day),
            min: row.min,
            max: row.max,
            avg: row.avg,
            last: row.last,
            use: riseOf(before, row, daily),
            on: Math.round(row.onSec),
            changes: row.changes,
            hours: row.hours,
        };
        if (row.last !== null) {
            if (before !== null) {
                // rounded: a day can have 23 or 25 hours
                const gap = Math.round((dayStart(day) - dayStart(beforeDay)) / 86_400_000);
                if (gap > 1) {
                    value.gap = gap;
                }
            }
            before = row.last;
            beforeDay = day;
        }
        days.push(value);
    }

    return {
        id: request.id || dp.oid,
        name: dp.name,
        room: dp.room,
        category: dp.category,
        unit: dp.unit,
        type: storageTypeName(dp.type),
        kind: kindOf(dp, falling),
        first: dayText(first),
        last: dayText(yesterday),
        days,
        ms: Date.now() - started,
    };
}
