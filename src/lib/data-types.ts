/**
 * Requests and answers of the commands for the stored data: `getDatapoints` and `getRawEntries` (named and built as in
 * history, sql and influxdb) and `getDailyValues`. Only types: the admin tab (`src-tab`) imports this file as well.
 */
import type { SourceKindName } from './walk-types';

/** The type of the values, named as in history, sql and influxdb */
export type StorageTypeName = 'Number' | 'String' | 'Boolean';

/** A datapoint with stored data */
export interface DatapointInfo {
    id: string;
    type: StorageTypeName;
    name: string | null;
    room: string | null;
    func: string | null;
    category: string | null;
    role: string | null;
    unit: string | null;
    /** False: it is not recorded anymore */
    active: boolean;
    /** Single values are kept: `getRawEntries` */
    values: boolean;
    /** It has daily statistics: `getDailyValues` */
    daily: boolean;
}

export interface DatapointsAnswer {
    success: true;
    /** Sorted by ID */
    result: DatapointInfo[];
    error?: string;
}

/** `getRawEntries`: one page of the stored values of one datapoint */
export interface RawEntriesRequest {
    id?: string;
    /** ms, ISO string or anything `new Date()` understands; included */
    start?: number | string;
    /** Included */
    end?: number | string;
    /** Default 100, at most 5000 */
    limit?: number;
    offset?: number;
    /** `desc` (default): newest first */
    sort?: 'asc' | 'desc';
    /** Do not count the entries of the period: faster for an export that reads page by page */
    noTotal?: boolean;
}

/** A stored change, or the 5 minute interval of a high-frequency datapoint */
export interface RawEntry {
    /** Time of the change, or the start of the interval */
    ts: number;
    /** The value, or the mean of the interval */
    val: ioBroker.StateValue;
    /** Text of the value from `common.states`, e.g. "open" for 2 */
    text?: string;
    ack?: boolean;
    from?: string;
    user?: string;
    /** `state.c` of an automation: the script */
    c?: string;
    src?: SourceKindName;
    /** Only for a 5 minute interval */
    min?: number;
    max?: number;
    last?: number;
}

export interface RawEntriesAnswer {
    id: string;
    name: string | null;
    type: StorageTypeName;
    unit: string | null;
    /** The entries of the whole period; not with `noTotal` */
    total?: number;
    /** How many of them are 5 minute intervals; not with `noTotal` */
    intervals?: number;
    limit: number;
    offset: number;
    sort: 'asc' | 'desc';
    result: RawEntry[];
    error?: string;
}

/**
 * What the daily values of a datapoint tell:
 * - `level`: the mean with minimum and maximum (a temperature, a power)
 * - `counter`: the rise of a reading (energy, water)
 * - `duration`: the time in the active state (light on, window open)
 */
export type DayKind = 'level' | 'counter' | 'duration';

/** `getDailyValues`: the daily statistics of one datapoint */
export interface DailyValuesRequest {
    id?: string;
    /** "2026-12-25", or a time of that day; default: 30 days up to `end` */
    start?: number | string;
    /** Included; default and at most yesterday, the last day that is over */
    end?: number | string;
}

/** One day; the days without values are missing in the answer */
export interface DayValue {
    /** Local calendar: "2026-12-25" */
    day: string;
    min: number | null;
    max: number | null;
    /** Mean of the hours */
    avg: number | null;
    /** The value at the end of the day */
    last: number | null;
    /** How much the reading rose since the end of the day before; a reset to 0 is taken into account */
    use: number | null;
    /** Only after days without values: the rise covers this number of days */
    gap?: number;
    /** Seconds in the active state (on, open, motion) */
    on: number;
    /** Changes of value */
    changes: number;
    /** Hours with statistics, 24 for a complete day */
    hours: number;
}

export interface DailyValuesAnswer {
    id: string;
    name: string | null;
    room: string | null;
    category: string | null;
    unit: string | null;
    type: StorageTypeName;
    /** What the daily values are, as far as the unit, the role and the course tell */
    kind: DayKind;
    /** The first recorded day */
    first: string;
    /** Yesterday, the last day that is over */
    last: string;
    days: DayValue[];
    /** Time to compute the answer in ms */
    ms: number;
    error?: string;
}
