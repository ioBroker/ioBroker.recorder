/*
 * The stored data as it is, for the data browser of the admin tab: the datapoints with data (`getDatapoints`) and the
 * values of one of them page by page (`getRawEntries`). The commands are the ones of history, sql and influxdb. They only
 * read: the recorder keeps what happened.
 */
import type { AggregateRow } from './aggregator';
import type {
    DatapointInfo,
    DatapointsAnswer,
    RawEntriesAnswer,
    RawEntriesRequest,
    RawEntry,
    StorageTypeName,
} from './data-types';
import { optionalTime } from './history';
import type { RawRow, Storage, WeekFile } from './storage';
import type { DpInfo, ValueType } from './types';
import { decodeValue } from './values';
import { sourceFields, stateText, type PendingData } from './walk';
import { weekKey, weekStart } from './week';

const DEFAULT_RAW_ENTRIES = 100;
/** At most this many entries per call, as in history, sql and influxdb */
export const MAX_RAW_ENTRIES = 5000;

const TYPE_NAMES: Record<ValueType, StorageTypeName> = {
    boolean: 'Boolean',
    number: 'Number',
    string: 'String',
    // the value of such a state is the JSON text
    json: 'String',
};

export function storageTypeName(type: ValueType): StorageTypeName {
    return TYPE_NAMES[type];
}

/** All datapoints with data, also the ones that are not recorded anymore */
export function listDatapoints(storage: Storage): DatapointsAnswer {
    const dps = storage.listDps();
    const kept = storage.dpsWithValues(dps.filter(dp => !dp.active).map(dp => dp.id));
    const result: DatapointInfo[] = [];
    for (const dp of dps) {
        const values = dp.active || kept.has(dp.id);
        const daily = dp.type === 'number' || dp.type === 'boolean';
        if (values || daily) {
            result.push({
                id: dp.oid,
                type: storageTypeName(dp.type),
                name: dp.name,
                room: dp.room,
                func: dp.func,
                category: dp.category,
                role: dp.role,
                unit: dp.unit,
                active: dp.active,
                values,
                daily,
            });
        }
    }
    return { success: true, result: result.sort((a, b) => (a.id < b.id ? -1 : 1)) };
}

/** A part of the period: a week file, the rows of it that are not written yet, or both */
interface Segment {
    start: number;
    file?: WeekFile;
    pending: RawRow[];
}

function ofInterval(row: AggregateRow): RawRow {
    return { ts: row.ts, val: row.avg, sval: null, ack: null, src: null, interval: row };
}

/** The parts of the period in the order of time */
function segmentsOf(storage: Storage, dp: number, from: number, to: number, data: PendingData): Segment[] {
    const segments = new Map<string, Segment>();
    for (const file of storage.listWeekFiles()) {
        if (file.end > from && file.start < to) {
            segments.set(file.key, { start: file.start, file, pending: [] });
        }
    }
    const own = (row: { ts: number; dp: number }): boolean => row.dp === dp && row.ts >= from && row.ts < to;
    const pending: RawRow[] = [
        ...data.events.filter(own).map(({ ts, val, sval, ack, src }) => ({ ts, val, sval, ack, src })),
        ...data.aggregates.filter(own).map(ofInterval),
    ];
    for (const row of pending) {
        const key = weekKey(row.ts);
        let segment = segments.get(key);
        if (!segment) {
            segment = { start: weekStart(row.ts), pending: [] };
            segments.set(key, segment);
        }
        segment.pending.push(row);
    }
    return [...segments.values()].sort((a, b) => a.start - b.start);
}

function toEntry(storage: Storage, dp: DpInfo, row: RawRow): RawEntry {
    const val = decodeValue(row, dp.type);
    if (row.interval) {
        const { min, max, last } = row.interval;
        return { ts: row.ts, val, min, max, last };
    }
    const text = stateText(dp.states, val);
    return {
        ts: row.ts,
        val,
        ...(text !== undefined && { text }),
        ack: !!row.ack,
        ...sourceFields(storage, row.src),
    };
}

/**
 * One page of the stored values of a datapoint: no aggregation, no value before the period and no rounding. For a
 * high-frequency datapoint these are the 5 minute intervals.
 *
 * Entries with the same time keep their order, so a long period can be read without large offsets: start at the time of
 * the last entry, with the number of entries already read at this time as offset.
 *
 * @param storage the storage
 * @param dp the datapoint
 * @param request the request; `id` is the one the caller asked for, e.g. the target of a recorded alias
 * @param data the data that is not written yet
 */
export function readRawEntries(
    storage: Storage,
    dp: DpInfo,
    request: RawEntriesRequest,
    data: PendingData,
): RawEntriesAnswer {
    const from = optionalTime(request.start, 'start') ?? 0;
    const to = Math.min((optionalTime(request.end, 'end') ?? Infinity) + 1, Number.MAX_SAFE_INTEGER);
    const limit = Math.min(Math.max(Math.trunc(Number(request.limit)) || DEFAULT_RAW_ENTRIES, 1), MAX_RAW_ENTRIES);
    const offset = Math.max(Math.trunc(Number(request.offset)) || 0, 0);
    const newest = request.sort !== 'asc';
    const noTotal = request.noTotal === true;

    const segments = segmentsOf(storage, dp.id, from, to, data);
    if (newest) {
        segments.reverse();
    }
    const rows: RawRow[] = [];
    let skip = offset;
    let total = 0;
    let intervals = 0;
    for (const { file, pending } of segments) {
        if (noTotal && rows.length >= limit) {
            break;
        }
        // without a total, a part is only counted to skip it
        if (!noTotal || skip) {
            const stored = file ? storage.countRawRows(file, dp.id, from, to) : { events: 0, intervals: 0 };
            const count = stored.events + stored.intervals + pending.length;
            total += count;
            intervals += stored.intervals + pending.filter(row => row.interval).length;
            if (skip >= count) {
                skip -= count;
                continue;
            }
        }
        const need = limit - rows.length;
        if (!need) {
            continue;
        }
        if (!pending.length && file) {
            rows.push(...storage.readRawRows(file, dp.id, from, to, newest, need, skip));
        } else {
            // the rows that are not written yet belong between the stored ones
            const all = file ? storage.readRawRows(file, dp.id, from, to, newest, skip + need, 0) : [];
            const unwritten = newest ? [...pending].reverse() : pending;
            // `sort` is stable: the unwritten ones are the later ones
            const merged = newest ? [...unwritten, ...all] : [...all, ...unwritten];
            merged.sort((a, b) => (newest ? b.ts - a.ts : a.ts - b.ts));
            rows.push(...merged.slice(skip, skip + need));
        }
        skip = 0;
    }

    return {
        id: request.id || dp.oid,
        name: dp.name,
        type: storageTypeName(dp.type),
        unit: dp.unit,
        ...(!noTotal && { total, intervals }),
        limit,
        offset,
        sort: newest ? 'desc' : 'asc',
        result: rows.map(row => toEntry(storage, dp, row)),
    };
}
