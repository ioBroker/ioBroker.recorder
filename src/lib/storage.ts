import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import type { AggregateRow } from './aggregator';
import type { StatDayRow } from './days';
import { initEventsSchema, initMetaSchema } from './schema';
import type { ProfileCell, StatHourRow, StoredStatHour } from './stats';
import {
    openDatabase,
    toNumber,
    toText,
    transaction,
    type Row,
    type SqliteDatabase,
    type SqliteStatement,
} from './sqlite';
import {
    DpClass,
    type DpDefinition,
    type DpInfo,
    type Keyframe,
    type AnomalyRecord,
    type AnomalyRule,
    type Baseline,
    type KeyframeRow,
    type RateInfo,
    type RecordedEvent,
    type SourceKind,
    type StoredRow,
    type ValueType,
} from './types';
import { parseWeekFileName, weekFileName, weekKey } from './week';

const DAY = 86_400_000;

export const META_FILE = 'meta.sqlite';

/** An open week file with its prepared statements */
interface WeekDb {
    key: string;
    fileName: string;
    db: SqliteDatabase;
    insertEvent: SqliteStatement;
    insertKeyframe: SqliteStatement;
    insertAggregate: SqliteStatement;
}

/** A file with the recording of one week */
export interface WeekFile {
    fileName: string;
    key: string;
    start: number;
    /** Not included */
    end: number;
}

/** A stored value: a row of `ev`, or the 5 minute interval of `agg5` with its mean as value */
export interface RawRow extends StoredRow {
    interval?: AggregateRow;
}

/** The rows of one write that belong to one week file */
interface WeekGroup {
    ts: number;
    events: RecordedEvent[];
    aggregates: AggregateRow[];
    keyframe?: Keyframe;
}

interface MetaStatements {
    insertDp: SqliteStatement;
    updateDp: SqliteStatement;
    setActive: SqliteStatement;
    insertSrc: SqliteStatement;
    getSrc: SqliteStatement;
    getStatDay: SqliteStatement;
    getStatHour: SqliteStatement;
}

export interface RetentionResult {
    /** Week files that were deleted completely */
    deletedFiles: string[];
    /** Rows deleted from the oldest remaining week file */
    trimmedRows: number;
}

/** Filters of the reading methods over all datapoints */
export interface EventFilter {
    /** Only these `dp.id`; `undefined`: all */
    dps?: number[];
    /** Only these `src.id`; `undefined`: all */
    srcs?: number[];
}

/** A source of changes as stored in `src` */
export interface SourceInfo {
    from: string | null;
    user: string | null;
    kind: SourceKind;
    /** `state.c` of an automation, e.g. the script of javascript; see `sourceComment` */
    comment: string | null;
}

/** Key of a source in the cache: from, user and comment */
function sourceKey(from: string | null, user: string | null, comment: string | null): string {
    return `${from ?? ''}\n${user ?? ''}\n${comment ?? ''}`;
}

/** `AND dp IN (...) AND src IN (...)`; the IDs are integers from the database, safe to inline */
function filterSql(filter: EventFilter | undefined): string {
    let sql = '';
    if (filter?.dps) {
        sql += ` AND dp IN (${filter.dps.map(id => Math.trunc(id)).join(',')})`;
    }
    if (filter?.srcs) {
        sql += ` AND src IN (${filter.srcs.map(id => Math.trunc(id)).join(',')})`;
    }
    return sql;
}

/** True if a filter excludes everything */
function filtersAll(filter: EventFilter | undefined): boolean {
    return filter?.dps?.length === 0 || filter?.srcs?.length === 0;
}

const STAT_HOUR_COLUMNS = 'ts, dp, how, min, max, avg, last, onSec, changes, updates, maxGap, bf';
const STAT_DAY_COLUMNS = 'day, dp, min, max, avg, last, onSec, changes, hours';
const PROFILE_COLUMNS = 'dp, how, n, nVal, mean, m2, pActive, avgChanges, avgUpdates, min, max';

function rowToProfile(row: Row): ProfileCell {
    return {
        n: toNumber(row.n) ?? 0,
        nVal: toNumber(row.nVal) ?? 0,
        mean: toNumber(row.mean),
        m2: Math.max(0, toNumber(row.m2) ?? 0),
        pActive: toNumber(row.pActive) ?? 0,
        avgChanges: toNumber(row.avgChanges) ?? 0,
        avgUpdates: toNumber(row.avgUpdates) ?? 0,
        min: toNumber(row.min),
        max: toNumber(row.max),
    };
}

function rowToStatHour(row: Row): StoredStatHour {
    return {
        ts: toNumber(row.ts) ?? 0,
        dp: toNumber(row.dp) ?? 0,
        how: toNumber(row.how) ?? 0,
        min: toNumber(row.min),
        max: toNumber(row.max),
        avg: toNumber(row.avg),
        last: toNumber(row.last),
        onSec: toNumber(row.onSec) ?? 0,
        changes: toNumber(row.changes) ?? 0,
        updates: toNumber(row.updates) ?? 0,
        maxGap: toNumber(row.maxGap) ?? 0,
        bf: toNumber(row.bf) === 1,
    };
}

function rowToStatDay(row: Row): StatDayRow {
    return {
        day: toNumber(row.day) ?? 0,
        dp: toNumber(row.dp) ?? 0,
        min: toNumber(row.min),
        max: toNumber(row.max),
        avg: toNumber(row.avg),
        last: toNumber(row.last),
        onSec: toNumber(row.onSec) ?? 0,
        changes: toNumber(row.changes) ?? 0,
        hours: toNumber(row.hours) ?? 0,
    };
}

function rowToEvent(row: Row): RecordedEvent {
    return {
        ts: toNumber(row.ts) ?? 0,
        dp: toNumber(row.dp) ?? 0,
        val: toNumber(row.val),
        sval: toText(row.sval),
        ack: toNumber(row.ack) === 1,
        src: toNumber(row.src),
    };
}

/** Columns read from the event tables */
const COLUMNS = {
    ev: 'ts, val, sval, ack, src',
    agg5: 'ts, dp, min, max, avg, last',
} as const;

function rowToStored(row: Row): StoredRow {
    const ack = toNumber(row.ack);
    return {
        ts: toNumber(row.ts) ?? 0,
        val: toNumber(row.val),
        sval: toText(row.sval),
        ack: ack === null ? null : ack !== 0,
        src: toNumber(row.src),
    };
}

function rowToAggregate(row: Row): AggregateRow {
    return {
        ts: toNumber(row.ts) ?? 0,
        dp: toNumber(row.dp) ?? 0,
        min: toNumber(row.min) ?? 0,
        max: toNumber(row.max) ?? 0,
        avg: toNumber(row.avg) ?? 0,
        last: toNumber(row.last) ?? 0,
    };
}

function rowToDp(row: Row): DpInfo {
    return {
        id: toNumber(row.id) ?? 0,
        oid: toText(row.oid) ?? '',
        name: toText(row.name),
        room: toText(row.room),
        func: toText(row.func),
        role: toText(row.role),
        unit: toText(row.unit),
        devType: toText(row.devType),
        category: toText(row.category),
        cls: toNumber(row.cls) ?? DpClass.Discrete,
        type: (toText(row.type) ?? 'json') as ValueType,
        states: toText(row.states),
        firstSeen: toNumber(row.firstSeen) ?? 0,
        lastSeen: toNumber(row.lastSeen) ?? 0,
        active: toNumber(row.active) === 1,
    };
}

/**
 * The storage layer: `meta.sqlite` for master data and statistics, one `ev-YYYY-Www.sqlite` per
 * ISO week (UTC) for events, keyframes and aggregates. All calls are synchronous; a batch of
 * several thousand rows takes a few milliseconds.
 */
export class Storage {
    private meta: SqliteDatabase | null = null;
    private stmts: MetaStatements | null = null;
    private readonly weeks = new Map<string, WeekDb>();
    private readonly dpsByOid = new Map<string, DpInfo>();
    private readonly dpsById = new Map<number, DpInfo>();
    private readonly sources = new Map<string, number>();
    private readonly sourcesById = new Map<number, SourceInfo>();

    public constructor(public readonly dataDir: string) {}

    /** Opens `meta.sqlite` and loads master data into memory */
    public open(): void {
        if (!existsSync(this.dataDir)) {
            mkdirSync(this.dataDir, { recursive: true });
        }
        this.meta = openDatabase(join(this.dataDir, META_FILE));
        initMetaSchema(this.meta);

        this.stmts = {
            insertDp: this.meta.prepare(
                `INSERT INTO dp (oid, name, room, func, role, unit, devType, category, cls, type, states, firstSeen, lastSeen, active)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
            ),
            updateDp: this.meta.prepare(
                `UPDATE dp SET name = ?, room = ?, func = ?, role = ?, unit = ?, devType = ?, category = ?, cls = ?, type = ?,
                 states = ?, lastSeen = ?, active = 1 WHERE id = ?`,
            ),
            setActive: this.meta.prepare('UPDATE dp SET active = ? WHERE id = ?'),
            insertSrc: this.meta.prepare('INSERT INTO src (fromId, userId, kind, comment) VALUES (?, ?, ?, ?)'),
            getSrc: this.meta.prepare('SELECT id FROM src WHERE fromId IS ? AND userId IS ? AND comment IS ?'),
            getStatDay: this.meta.prepare(`SELECT ${STAT_DAY_COLUMNS} FROM stat_day WHERE day = ? AND dp = ?`),
            getStatHour: this.meta.prepare(`SELECT ${STAT_HOUR_COLUMNS} FROM stat_hour WHERE ts = ? AND dp = ?`),
        };

        for (const row of this.meta.prepare('SELECT * FROM dp').all()) {
            const dp = rowToDp(row);
            this.dpsByOid.set(dp.oid, dp);
            this.dpsById.set(dp.id, dp);
        }
        for (const row of this.meta.prepare('SELECT id, fromId, userId, kind, comment FROM src').all()) {
            const from = toText(row.fromId);
            const user = toText(row.userId);
            const comment = toText(row.comment);
            const id = toNumber(row.id) ?? 0;
            this.sources.set(sourceKey(from, user, comment), id);
            this.sourcesById.set(id, { from, user, kind: toNumber(row.kind) ?? 3, comment });
        }
    }

    /** Closes all files. Pending data must have been written before. */
    public close(): void {
        for (const week of this.weeks.values()) {
            week.db.close();
        }
        this.weeks.clear();
        this.meta?.close();
        this.meta = null;
        this.stmts = null;
    }

    private get metaDb(): SqliteDatabase {
        if (!this.meta) {
            throw new Error('Storage is not open');
        }
        return this.meta;
    }

    private get statements(): MetaStatements {
        if (!this.stmts) {
            throw new Error('Storage is not open');
        }
        return this.stmts;
    }

    // ---------------------------------------------------------------- master data

    public getDp(oid: string): DpInfo | undefined {
        return this.dpsByOid.get(oid);
    }

    public getDpById(id: number): DpInfo | undefined {
        return this.dpsById.get(id);
    }

    /** All datapoints that were ever recorded */
    public listDps(): DpInfo[] {
        return [...this.dpsById.values()];
    }

    /** Inserts or updates a datapoint and marks it as active */
    public upsertDp(def: DpDefinition, now: number = Date.now()): DpInfo {
        const existing = this.dpsByOid.get(def.oid);
        if (existing) {
            this.statements.updateDp.run(
                def.name,
                def.room,
                def.func,
                def.role,
                def.unit,
                def.devType,
                def.category,
                def.cls,
                def.type,
                def.states,
                now,
                existing.id,
            );
            Object.assign(existing, def, { lastSeen: now, active: true });
            return existing;
        }
        const result = this.statements.insertDp.run(
            def.oid,
            def.name,
            def.room,
            def.func,
            def.role,
            def.unit,
            def.devType,
            def.category,
            def.cls,
            def.type,
            def.states,
            now,
            now,
        );
        const dp: DpInfo = { ...def, id: Number(result.lastInsertRowid), firstSeen: now, lastSeen: now, active: true };
        this.dpsByOid.set(dp.oid, dp);
        this.dpsById.set(dp.id, dp);
        return dp;
    }

    /**
     * Adds a datapoint the other host of a redundant pair has recorded, without recording it here. A known one only learns
     * since when there are values
     */
    public adoptDp(def: DpDefinition, firstSeen: number, lastSeen: number): DpInfo {
        const existing = this.dpsByOid.get(def.oid);
        const setSeen = this.metaDb.prepare('UPDATE dp SET firstSeen = ?, lastSeen = ? WHERE id = ?');
        const dp = existing ?? this.upsertDp(def, lastSeen);
        if (!existing) {
            this.statements.setActive.run(0, dp.id);
            dp.active = false;
        }
        dp.firstSeen = Math.min(dp.firstSeen, firstSeen);
        dp.lastSeen = Math.max(dp.lastSeen, lastSeen);
        setSeen.run(dp.firstSeen, dp.lastSeen, dp.id);
        return dp;
    }

    /** Runs several changes of master data (e.g. `upsertDp` for a whole selection) in one transaction */
    public batchMeta<T>(fn: () => T): T {
        return transaction(this.metaDb, fn);
    }

    /** Marks all datapoints whose ID is not in `activeIds` as inactive. Their data is kept. */
    public deactivateAllExcept(activeIds: Set<number>): number {
        let count = 0;
        transaction(this.metaDb, () => {
            for (const dp of this.dpsById.values()) {
                if (dp.active && !activeIds.has(dp.id)) {
                    this.statements.setActive.run(0, dp.id);
                    dp.active = false;
                    count++;
                }
            }
        });
        return count;
    }

    /**
     * Returns the ID of a source (`state.from` + `state.user` + the comment of an automation), creating it if needed
     *
     * @param from `state.from`
     * @param user `state.user`
     * @param kind kind of the source
     * @param comment `state.c` as `sourceComment` gives it: only for automations
     */
    public getSourceId(from: string | undefined, user: string | undefined, kind: SourceKind, comment?: string): number {
        const key = sourceKey(from ?? null, user ?? null, comment ?? null);
        const cached = this.sources.get(key);
        if (cached !== undefined) {
            return cached;
        }
        let id = toNumber(this.statements.getSrc.get(from ?? null, user ?? null, comment ?? null)?.id);
        if (id === null) {
            id = Number(
                this.statements.insertSrc.run(from ?? null, user ?? null, kind, comment ?? null).lastInsertRowid,
            );
        }
        this.sources.set(key, id);
        this.sourcesById.set(id, { from: from ?? null, user: user ?? null, kind, comment: comment ?? null });
        return id;
    }

    // ---------------------------------------------------------------- week files

    private openWeek(ts: number): WeekDb {
        const key = weekKey(ts);
        let week = this.weeks.get(key);
        if (!week) {
            const fileName = weekFileName(ts);
            const db = openDatabase(join(this.dataDir, fileName));
            initEventsSchema(db, fileName);
            week = {
                key,
                fileName,
                db,
                insertEvent: db.prepare('INSERT INTO ev (ts, dp, val, sval, ack, src) VALUES (?, ?, ?, ?, ?, ?)'),
                insertKeyframe: db.prepare('INSERT OR REPLACE INTO keyframe (ts, dp, val, sval) VALUES (?, ?, ?, ?)'),
                // OR REPLACE: an interval written partially on unload is completed after a restart
                insertAggregate: db.prepare(
                    'INSERT OR REPLACE INTO agg5 (ts, dp, min, max, avg, last) VALUES (?, ?, ?, ?, ?, ?)',
                ),
            };
            this.weeks.set(key, week);
        }
        return week;
    }

    /**
     * Opens the week files that overlap `[from, to)` for several reads in a row; without it every read
     * opens and closes them. The next write closes the ones that are not needed.
     */
    public openRange(from: number, to: number): void {
        for (const file of this.listWeekFiles()) {
            if (file.end > from && file.start < to) {
                this.openWeek(file.start);
            }
        }
    }

    /** Closes week files that are not the current week and were not used by the last write */
    private closeIdleWeeks(keep: Set<string>): void {
        const current = weekKey(Date.now());
        for (const [key, week] of this.weeks) {
            if (key !== current && !keep.has(key)) {
                week.db.close();
                this.weeks.delete(key);
            }
        }
    }

    /**
     * Writes a batch of events, 5 minute aggregates and optionally a keyframe: one transaction per
     * affected week file (normally exactly one).
     */
    public write(events: RecordedEvent[], keyframe?: Keyframe, aggregates: AggregateRow[] = []): void {
        const byWeek = new Map<string, WeekGroup>();
        const groupOf = (ts: number): WeekGroup => {
            const key = weekKey(ts);
            let group = byWeek.get(key);
            if (!group) {
                group = { ts, events: [], aggregates: [] };
                byWeek.set(key, group);
            }
            return group;
        };
        for (const event of events) {
            groupOf(event.ts).events.push(event);
        }
        for (const row of aggregates) {
            groupOf(row.ts).aggregates.push(row);
        }
        if (keyframe?.rows.length) {
            groupOf(keyframe.ts).keyframe = keyframe;
        }

        for (const group of byWeek.values()) {
            const week = this.openWeek(group.ts);
            transaction(week.db, () => {
                for (const e of group.events) {
                    week.insertEvent.run(e.ts, e.dp, e.val, e.sval, e.ack ? 1 : 0, e.src);
                }
                for (const a of group.aggregates) {
                    week.insertAggregate.run(a.ts, a.dp, a.min, a.max, a.avg, a.last);
                }
                if (group.keyframe) {
                    const ts = group.keyframe.ts;
                    for (const row of group.keyframe.rows) {
                        week.insertKeyframe.run(ts, row.dp, row.val, row.sval);
                    }
                }
            });
        }
        this.closeIdleWeeks(new Set(byWeek.keys()));
    }

    /** All week files in the data directory, sorted by time */
    public listWeekFiles(): WeekFile[] {
        if (!existsSync(this.dataDir)) {
            return [];
        }
        return readdirSync(this.dataDir)
            .map(fileName => {
                const parsed = parseWeekFileName(fileName);
                return parsed ? { fileName, ...parsed } : null;
            })
            .filter(f => f !== null)
            .sort((a, b) => a.start - b.start);
    }

    /**
     * Calls `fn` for every week file that overlaps `[from, to)`. Files that are not open are opened
     * for the call and closed again.
     */
    public forEachWeek(from: number, to: number, fn: (db: SqliteDatabase) => void): void {
        for (const file of this.listWeekFiles()) {
            if (file.end > from && file.start < to) {
                this.withWeekFile(file, fn);
            }
        }
    }

    /** Calls `fn` with the database of a week file, opening and closing it if it is not open */
    private withWeekFile(file: { key: string; fileName: string }, fn: (db: SqliteDatabase) => void): void {
        const open = this.weeks.get(file.key);
        if (open) {
            fn(open.db);
            return;
        }
        const db = openDatabase(join(this.dataDir, file.fileName));
        try {
            fn(db);
        } finally {
            db.close();
        }
    }

    /** Number of events in `[from, to)` */
    public countEvents(from: number, to: number): number {
        let count = 0;
        this.forEachWeek(from, to, db => {
            count +=
                toNumber(db.prepare('SELECT COUNT(*) AS n FROM ev WHERE ts >= ? AND ts < ?').get(from, to)?.n) ?? 0;
        });
        return count;
    }

    /** Number of events per `dp.id` in `[from, to)` */
    public countEventsPerDp(from: number, to: number): Map<number, number> {
        const counts = new Map<number, number>();
        this.forEachWeek(from, to, db => {
            for (const row of db
                .prepare('SELECT dp, COUNT(*) AS n FROM ev WHERE ts >= ? AND ts < ? GROUP BY dp')
                .all(from, to)) {
                const dp = toNumber(row.dp) ?? 0;
                counts.set(dp, (counts.get(dp) || 0) + (toNumber(row.n) ?? 0));
            }
        });
        return counts;
    }

    // ---------------------------------------------------------------- reading

    /**
     * Calls `fn` for the week files that overlap `[from, to)`, oldest or newest first, as long as it
     * returns `true`.
     */
    private scanWeeks(from: number, to: number, newestFirst: boolean, fn: (db: SqliteDatabase) => boolean): void {
        const files = this.listWeekFiles().filter(f => f.end > from && f.start < to);
        if (newestFirst) {
            files.reverse();
        }
        for (const file of files) {
            let more = true;
            this.withWeekFile(file, db => {
                more = fn(db);
            });
            if (!more) {
                break;
            }
        }
    }

    /**
     * Rows of one datapoint in `[from, to)` of `ev` or `agg5`, sorted by time. With `limit` only the
     * oldest ones, or with `newest` the newest ones.
     */
    private readRange(
        table: 'ev' | 'agg5',
        dp: number,
        from: number,
        to: number,
        limit: number | undefined,
        newest: boolean,
    ): Row[] {
        const rows: Row[] = [];
        const order = newest ? 'DESC' : 'ASC';
        const sql = `SELECT ${COLUMNS[table]} FROM ${table} WHERE dp = ? AND ts >= ? AND ts < ? ORDER BY ts ${order}, rowid ${order}`;
        this.scanWeeks(from, to, newest, db => {
            const found = limit
                ? db.prepare(`${sql} LIMIT ?`).all(dp, from, to, limit - rows.length)
                : db.prepare(sql).all(dp, from, to);
            rows.push(...found);
            return !limit || rows.length < limit;
        });
        return newest ? rows.reverse() : rows;
    }

    /** The first row of `ev` or `agg5` of a datapoint at or after `ts` */
    private readFirstFrom(table: 'ev' | 'agg5', dp: number, ts: number): Row | null {
        let result: Row | null = null;
        const sql = `SELECT ${COLUMNS[table]} FROM ${table} WHERE dp = ? AND ts >= ? ORDER BY ts, rowid LIMIT 1`;
        this.scanWeeks(ts, Infinity, false, db => {
            result = db.prepare(sql).get(dp, ts) ?? null;
            return !result;
        });
        return result;
    }

    /** Events of one datapoint in `[from, to)`, sorted by time; see `readRange` for `limit` */
    public readEvents(dp: number, from: number, to: number, limit?: number, newest = false): StoredRow[] {
        return this.readRange('ev', dp, from, to, limit, newest).map(rowToStored);
    }

    /** The first event of a datapoint at or after `ts` */
    public readEventFrom(dp: number, ts: number): StoredRow | null {
        const row = this.readFirstFrom('ev', dp, ts);
        return row ? rowToStored(row) : null;
    }

    /**
     * The value of a datapoint before `ts`: its last event, or the hourly keyframe if that is later.
     * Thanks to the keyframes, a value that did not change for weeks is found in the week of `ts`.
     */
    public readValueBefore(dp: number, ts: number): StoredRow | null {
        let result: StoredRow | null = null;
        this.scanWeeks(0, ts, true, db => {
            const event = db
                .prepare(`SELECT ${COLUMNS.ev} FROM ev WHERE dp = ? AND ts < ? ORDER BY ts DESC, rowid DESC LIMIT 1`)
                .get(dp, ts);
            if (event) {
                result = rowToStored(event);
            }
            const keyframeTs = toNumber(db.prepare('SELECT MAX(ts) AS ts FROM keyframe WHERE ts < ?').get(ts)?.ts);
            if (keyframeTs !== null && (!result || keyframeTs > result.ts)) {
                const row = db.prepare('SELECT val, sval FROM keyframe WHERE ts = ? AND dp = ?').get(keyframeTs, dp);
                if (row) {
                    result = { ts: keyframeTs, val: toNumber(row.val), sval: toText(row.sval), ack: null, src: null };
                }
            }
            // a keyframe holds every datapoint that had a value: older files cannot know more
            return !result && keyframeTs === null;
        });
        return result;
    }

    /** 5 minute aggregates of one datapoint with a start in `[from, to)`; see `readRange` for `limit` */
    public readAggregates(dp: number, from: number, to: number, limit?: number, newest = false): AggregateRow[] {
        return this.readRange('agg5', dp, from, to, limit, newest).map(rowToAggregate);
    }

    /** Number of events and 5 minute aggregates of one datapoint in `[from, to)` of one week file */
    public countRawRows(
        file: WeekFile,
        dp: number,
        from: number,
        to: number,
    ): {
        events: number;
        intervals: number;
    } {
        const count = (db: SqliteDatabase, table: 'ev' | 'agg5'): number =>
            toNumber(
                db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE dp = ? AND ts >= ? AND ts < ?`).get(dp, from, to)
                    ?.n,
            ) ?? 0;
        let result = { events: 0, intervals: 0 };
        this.withWeekFile(file, db => {
            result = { events: count(db, 'ev'), intervals: count(db, 'agg5') };
        });
        return result;
    }

    /**
     * Events and 5 minute aggregates of one datapoint in `[from, to)` of one week file, in the order of time or, with
     * `newest`, backwards. Both have an index by datapoint and time: nothing has to be sorted.
     */
    public readRawRows(
        file: WeekFile,
        dp: number,
        from: number,
        to: number,
        newest: boolean,
        limit: number,
        offset: number,
    ): RawRow[] {
        const order = newest ? 'DESC' : 'ASC';
        const where = 'WHERE dp = ? AND ts >= ? AND ts < ?';
        const sql = `SELECT ts, 0 AS agg, rowid AS r, dp, val, sval, ack, src, NULL AS min, NULL AS max, NULL AS last FROM ev ${where}
            UNION ALL SELECT ts, 1, rowid, dp, avg, NULL, NULL, NULL, min, max, last FROM agg5 ${where}
            ORDER BY ts ${order}, agg ${order}, r ${order} LIMIT ? OFFSET ?`;
        let rows: Row[] = [];
        this.withWeekFile(file, db => {
            rows = db.prepare(sql).all(dp, from, to, dp, from, to, limit, offset);
        });
        return rows.map(row => {
            const stored: RawRow = rowToStored(row);
            if (toNumber(row.agg) === 1) {
                stored.interval = rowToAggregate({ ...row, avg: row.val });
            }
            return stored;
        });
    }

    /** Which of these datapoints have events or 5 minute aggregates */
    public dpsWithValues(ids: number[]): Set<number> {
        const found = new Set<number>();
        this.scanWeeks(0, Infinity, true, db => {
            const statements = ['ev', 'agg5'].map(table => db.prepare(`SELECT dp FROM ${table} WHERE dp = ? LIMIT 1`));
            for (const id of ids) {
                if (!found.has(id) && statements.some(statement => statement.get(id))) {
                    found.add(id);
                }
            }
            return found.size < ids.length;
        });
        return found;
    }

    /** The first 5 minute aggregate of a datapoint that starts at or after `ts` */
    public readAggregateFrom(dp: number, ts: number): AggregateRow | null {
        const row = this.readFirstFrom('agg5', dp, ts);
        return row ? rowToAggregate(row) : null;
    }

    /**
     * The first hourly keyframe of a datapoint in `[from, to)`. If nothing is known before a range,
     * e.g. because the recording started within it, the keyframe written at the start has the value.
     */
    public readKeyframeFrom(dp: number, from: number, to: number): StoredRow | null {
        let result: StoredRow | null = null;
        const sql = 'SELECT ts, val, sval FROM keyframe WHERE ts >= ? AND ts < ? AND dp = ? ORDER BY ts LIMIT 1';
        this.scanWeeks(from, to, false, db => {
            const row = db.prepare(sql).get(from, to, dp);
            if (row) {
                result = {
                    ts: toNumber(row.ts) ?? from,
                    val: toNumber(row.val),
                    sval: toText(row.sval),
                    ack: null,
                    src: null,
                };
            }
            return !result;
        });
        return result;
    }

    /** The last 5 minute aggregate of a datapoint that starts before `ts` */
    public readAggregateBefore(dp: number, ts: number): AggregateRow | null {
        let result: AggregateRow | null = null;
        const sql = `SELECT ${COLUMNS.agg5} FROM agg5 WHERE dp = ? AND ts < ? ORDER BY ts DESC LIMIT 1`;
        this.scanWeeks(0, ts, true, db => {
            const row = db.prepare(sql).get(dp, ts);
            result = row ? rowToAggregate(row) : null;
            return !result;
        });
        return result;
    }

    // ---------------------------------------------------------------- rates

    /** The measured change rates by `dp.id` */
    public loadRates(): Map<number, RateInfo> {
        const rates = new Map<number, RateInfo>();
        for (const row of this.metaDb.prepare('SELECT dp, perMin, maxPerMin, high, ts FROM rate').all()) {
            rates.set(toNumber(row.dp) ?? 0, {
                perMin: toNumber(row.perMin) ?? 0,
                maxPerMin: toNumber(row.maxPerMin) ?? 0,
                high: toNumber(row.high) === 1,
                ts: toNumber(row.ts) ?? 0,
            });
        }
        return rates;
    }

    /** Stores measured change rates, in one transaction */
    public saveRates(rates: Map<number, RateInfo>): void {
        const db = this.metaDb;
        const upsert = db.prepare(
            'INSERT OR REPLACE INTO rate (dp, perMin, maxPerMin, high, ts) VALUES (?, ?, ?, ?, ?)',
        );
        transaction(db, () => {
            for (const [dp, rate] of rates) {
                upsert.run(dp, rate.perMin, rate.maxPerMin, rate.high ? 1 : 0, rate.ts);
            }
        });
    }

    // ---------------------------------------------------------------- statistics and anomalies

    /**
     * Stores the statistics of hours (appended: the table is clustered by time).
     *
     * @param rows the statistics
     * @param backfill computed from the recording (`bf = 1`)
     */
    public writeStatHours(rows: StatHourRow[], backfill = false): void {
        const db = this.metaDb;
        const insert = db.prepare(
            'INSERT OR REPLACE INTO stat_hour (ts, dp, how, min, max, avg, last, onSec, changes, updates, maxGap, bf) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        transaction(db, () => {
            for (const row of rows) {
                insert.run(
                    row.ts,
                    row.dp,
                    row.how,
                    row.min,
                    row.max,
                    row.avg,
                    row.last,
                    row.onSec,
                    row.changes,
                    row.updates,
                    row.maxGap,
                    backfill ? 1 : 0,
                );
            }
        });
    }

    /** The statistics of all datapoints in `[from, to)`, in the order of time */
    public readStatHourRange(from: number, to: number): StoredStatHour[] {
        return this.metaDb
            .prepare(
                'SELECT ts, dp, how, min, max, avg, last, onSec, changes, updates, maxGap, bf FROM stat_hour WHERE ts >= ? AND ts < ?',
            )
            .all(from, to)
            .map(rowToStatHour);
    }

    /** The statistics of a datapoint in `[from, to)` */
    public readStatHours(dp: number, from: number, to: number): StoredStatHour[] {
        return this.metaDb
            .prepare(`SELECT ${STAT_HOUR_COLUMNS} FROM stat_hour WHERE ts >= ? AND ts < ? AND dp = ?`)
            .all(from, to, dp)
            .map(rowToStatHour);
    }

    /**
     * Replaces the profile of one hour of the week (one transaction; the daily rebuild writes the
     * 168 hours one after the other).
     *
     * @param how the hour of the week
     * @param cells the cells of the datapoints in that hour
     */
    public writeProfileHour(how: number, cells: Iterable<[number, ProfileCell]>): void {
        const db = this.metaDb;
        const insert = db.prepare(`INSERT INTO profile (${PROFILE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        transaction(db, () => {
            db.prepare('DELETE FROM profile WHERE how = ?').run(how);
            for (const [dp, cell] of cells) {
                insert.run(
                    dp,
                    how,
                    cell.n,
                    cell.nVal,
                    cell.mean,
                    cell.m2,
                    cell.pActive,
                    cell.avgChanges,
                    cell.avgUpdates,
                    cell.min,
                    cell.max,
                );
            }
        });
    }

    /**
     * The profile cells by datapoint and hour of the week.
     *
     * @param hows only these hours of the week (`null`: all)
     * @param dp only this datapoint
     */
    public readProfile(hows: number[] | null, dp?: number): Map<number, Map<number, ProfileCell>> {
        const result = new Map<number, Map<number, ProfileCell>>();
        const where: string[] = [];
        if (hows) {
            where.push(`how IN (${hows.map(how => Math.floor(how)).join(',') || '-1'})`);
        }
        if (dp !== undefined) {
            where.push(`dp = ${Math.floor(dp)}`);
        }
        const sql = `SELECT ${PROFILE_COLUMNS} FROM profile${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
        for (const row of this.metaDb.prepare(sql).all()) {
            const id = toNumber(row.dp) ?? 0;
            let cells = result.get(id);
            if (!cells) {
                cells = new Map();
                result.set(id, cells);
            }
            cells.set(toNumber(row.how) ?? 0, rowToProfile(row));
        }
        return result;
    }

    /** Replaces all baselines */
    public saveBaselines(baselines: Map<number, Baseline>, now: number = Date.now()): void {
        const db = this.metaDb;
        const insert = db.prepare(
            'INSERT INTO baseline (dp, since, liveSince, hours, updates, changes, maxGap, onP95, onCount, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        );
        transaction(db, () => {
            db.exec('DELETE FROM baseline');
            for (const b of baselines.values()) {
                insert.run(
                    b.dp,
                    b.since,
                    b.liveSince,
                    b.hours,
                    b.updates,
                    b.changes,
                    b.maxGap,
                    b.onP95,
                    b.onCount,
                    now,
                );
            }
        });
    }

    /** The stored baselines and when they were computed */
    public loadBaselines(): { baselines: Map<number, Baseline>; ts: number | null } {
        const baselines = new Map<number, Baseline>();
        let ts: number | null = null;
        const sql = 'SELECT dp, since, liveSince, hours, updates, changes, maxGap, onP95, onCount, ts FROM baseline';
        for (const row of this.metaDb.prepare(sql).all()) {
            const dp = toNumber(row.dp) ?? 0;
            baselines.set(dp, {
                dp,
                since: toNumber(row.since) ?? 0,
                liveSince: toNumber(row.liveSince),
                hours: toNumber(row.hours) ?? 0,
                updates: toNumber(row.updates) ?? 0,
                changes: toNumber(row.changes) ?? 0,
                maxGap: toNumber(row.maxGap) ?? 0,
                onP95: toNumber(row.onP95) ?? 0,
                onCount: toNumber(row.onCount) ?? 0,
            });
            const computed = toNumber(row.ts);
            if (computed !== null && (ts === null || computed > ts)) {
                ts = computed;
            }
        }
        return { baselines, ts };
    }

    /** The first hour of the statistics, the first live hour and the last hour computed from the recording */
    public statHourBounds(): { first: number | null; firstLive: number | null; lastBackfill: number | null } {
        // each one a seek in the primary key or in the index (bf, ts)
        const value = (sql: string): number | null => toNumber(this.metaDb.prepare(sql).get()?.ts);
        return {
            first: value('SELECT MIN(ts) AS ts FROM stat_hour'),
            firstLive: value('SELECT MIN(ts) AS ts FROM stat_hour WHERE bf = 0'),
            lastBackfill: value('SELECT MAX(ts) AS ts FROM stat_hour WHERE bf = 1'),
        };
    }

    /** The first hour with statistics at or after `from`, `null` if there is none */
    public nextStatHour(from: number): number | null {
        return toNumber(this.metaDb.prepare('SELECT MIN(ts) AS ts FROM stat_hour WHERE ts >= ?').get(from)?.ts);
    }

    /** The number of rows of the hourly statistics in `[from, to)` */
    public countStatHours(from: number, to: number): number {
        const sql = 'SELECT COUNT(*) AS n FROM stat_hour WHERE ts >= ? AND ts < ?';
        return toNumber(this.metaDb.prepare(sql).get(from, to)?.n) ?? 0;
    }

    /** Deletes the hourly statistics before `cutoff`; the number of deleted rows */
    public deleteStatHours(cutoff: number): number {
        return Number(this.metaDb.prepare('DELETE FROM stat_hour WHERE ts < ?').run(cutoff).changes);
    }

    /** Stores daily statistics. A row that was computed from more hours is kept */
    public writeStatDays(rows: StatDayRow[]): void {
        const db = this.metaDb;
        const columns = ['min', 'max', 'avg', 'last', 'onSec', 'changes', 'hours'];
        const upsert = db.prepare(
            `INSERT INTO stat_day (${STAT_DAY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (day, dp) DO UPDATE SET ${columns.map(name => `${name} = excluded.${name}`).join(', ')}
            WHERE excluded.hours >= stat_day.hours`,
        );
        transaction(db, () => {
            for (const { day, dp, min, max, avg, last, onSec, changes, hours } of rows) {
                upsert.run(day, dp, min, max, avg, last, onSec, changes, hours);
            }
        });
    }

    /** How many rows of the hourly statistics the daily ones of `day` were computed from */
    public countDayHours(day: number): number {
        return toNumber(this.metaDb.prepare('SELECT SUM(hours) AS n FROM stat_day WHERE day = ?').get(day)?.n) ?? 0;
    }

    /** The daily statistics of one datapoint on one day */
    public readStatDay(dp: number, day: number): StatDayRow | null {
        const row = this.statements.getStatDay.get(day, dp);
        return row ? rowToStatDay(row) : null;
    }

    /** The statistics of one datapoint in the hour that starts at `ts` */
    public readStatHour(dp: number, ts: number): StoredStatHour | null {
        const row = this.statements.getStatHour.get(ts, dp);
        return row ? rowToStatHour(row) : null;
    }

    /** The daily statistics of the days `from` to `to` (both included), in the order of time */
    public readStatDays(from: number, to: number): StatDayRow[] {
        return this.metaDb
            .prepare(`SELECT ${STAT_DAY_COLUMNS} FROM stat_day WHERE day >= ? AND day <= ? ORDER BY day, dp`)
            .all(from, to)
            .map(rowToStatDay);
    }

    /** The oldest days from `from` to `to`: at least `limit` rows, the last day is complete */
    public readStatDaysFrom(from: number, to: number, limit: number): StatDayRow[] {
        const last = toNumber(
            this.metaDb
                .prepare('SELECT day FROM stat_day WHERE day >= ? AND day <= ? ORDER BY day LIMIT 1 OFFSET ?')
                .get(from, to, limit - 1)?.day,
        );
        return this.readStatDays(from, last ?? to);
    }

    /** Deletes the daily statistics before `day`; the number of deleted rows */
    public deleteStatDays(day: number): number {
        return Number(this.metaDb.prepare('DELETE FROM stat_day WHERE day < ?').run(day).changes);
    }

    /** Deletes the anomalies before `cutoff`; the number of deleted rows */
    public deleteAnomalies(cutoff: number): number {
        return Number(this.metaDb.prepare('DELETE FROM anomaly WHERE ts < ?').run(cutoff).changes);
    }

    /** Stores a new anomaly; its ID */
    public insertAnomaly(anomaly: Omit<AnomalyRecord, 'id'>): number {
        const result = this.metaDb
            .prepare('INSERT INTO anomaly (dp, rule, ts, endTs, ackTs, val, text) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(anomaly.dp, anomaly.rule, anomaly.ts, anomaly.endTs, anomaly.ackTs, anomaly.val, anomaly.text);
        return Number(result.lastInsertRowid);
    }

    /** Sets the end and the acknowledgement of an anomaly */
    public updateAnomaly(id: number, endTs: number | null, ackTs: number | null): void {
        this.metaDb.prepare('UPDATE anomaly SET endTs = ?, ackTs = ? WHERE id = ?').run(endTs, ackTs, id);
    }

    /**
     * Anomalies detected in `[from, to)`, newest first.
     *
     * @param from start
     * @param to end
     * @param filter `open`: neither over nor acknowledged, `running`: not over
     * @param limit at most, -1: all
     */
    public readAnomalies(
        from: number,
        to: number,
        filter: 'all' | 'open' | 'running' = 'all',
        limit = 1000,
    ): AnomalyRecord[] {
        const where = { all: '', open: ' AND endTs IS NULL AND ackTs IS NULL', running: ' AND endTs IS NULL' }[filter];
        const sql = `SELECT id, dp, rule, ts, endTs, ackTs, val, text FROM anomaly WHERE ts >= ? AND ts < ?${where} ORDER BY ts DESC, id DESC LIMIT ?`;
        return this.metaDb
            .prepare(sql)
            .all(from, to, limit)
            .map(row => ({
                id: toNumber(row.id) ?? 0,
                dp: toNumber(row.dp) ?? 0,
                rule: (toText(row.rule) ?? 'value') as AnomalyRule,
                ts: toNumber(row.ts) ?? 0,
                endTs: toNumber(row.endTs),
                ackTs: toNumber(row.ackTs),
                val: toNumber(row.val),
                text: toText(row.text) ?? '',
            }));
    }

    /** `state.from`, `state.user` and the kind of a source ID */
    public getSource(id: number): SourceInfo | undefined {
        return this.sourcesById.get(id);
    }

    /** The IDs of all sources of the given kinds */
    public sourceIdsOfKinds(kinds: Set<SourceKind>): number[] {
        const ids: number[] = [];
        for (const [id, source] of this.sourcesById) {
            if (kinds.has(source.kind)) {
                ids.push(id);
            }
        }
        return ids;
    }

    // ---------------------------------------------------------------- reading over all datapoints

    /** The time of the newest keyframe at or before `ts`, `null` if there is none */
    public keyframeAtOrBefore(ts: number): number | null {
        let found: number | null = null;
        this.scanWeeks(0, ts + 1, true, db => {
            found = toNumber(db.prepare('SELECT MAX(ts) AS ts FROM keyframe WHERE ts <= ?').get(ts)?.ts);
            return found === null;
        });
        return found;
    }

    /** The times of the keyframes in `[from, to)`: when the instance was running */
    public keyframeTimes(from: number, to: number): number[] {
        const times: number[] = [];
        this.scanWeeks(from, to, false, db => {
            // one seek per keyframe instead of a scan over all its rows
            const next = db.prepare('SELECT MIN(ts) AS ts FROM keyframe WHERE ts >= ? AND ts < ?');
            let ts = toNumber(next.get(from, to)?.ts);
            while (ts !== null) {
                times.push(ts);
                ts = toNumber(next.get(ts + 1, to)?.ts);
            }
            return true;
        });
        return times;
    }

    /** The rows of the keyframe at `ts` */
    public readKeyframe(ts: number): KeyframeRow[] {
        let rows: KeyframeRow[] = [];
        this.scanWeeks(ts, ts + 1, false, db => {
            rows = db
                .prepare('SELECT dp, val, sval FROM keyframe WHERE ts = ?')
                .all(ts)
                .map(row => ({ dp: toNumber(row.dp) ?? 0, val: toNumber(row.val), sval: toText(row.sval) }));
            return false;
        });
        return rows;
    }

    /**
     * The events of all (or the filtered) datapoints in `[from, to)`, sorted by time. With `limit`
     * only the oldest ones, or with `newest` the newest ones.
     */
    public readAllEvents(
        from: number,
        to: number,
        filter?: EventFilter,
        limit?: number,
        newest = false,
    ): RecordedEvent[] {
        if (filtersAll(filter)) {
            return [];
        }
        const rows: Row[] = [];
        const order = newest ? 'DESC' : 'ASC';
        const sql = `SELECT ts, dp, val, sval, ack, src FROM ev WHERE ts >= ? AND ts < ?${filterSql(filter)} ORDER BY ts ${order}, rowid ${order}`;
        this.scanWeeks(from, to, newest, db => {
            const found = limit
                ? db.prepare(`${sql} LIMIT ?`).all(from, to, limit - rows.length)
                : db.prepare(sql).all(from, to);
            rows.push(...found);
            return !limit || rows.length < limit;
        });
        const events = rows.map(rowToEvent);
        return newest ? events.reverse() : events;
    }

    /**
     * The oldest rows of all datapoints in `[from, to]`. At least `limit` ones if there are so many: the ones with the
     * time of the last row are complete, so that the next part can start after it.
     */
    private readRowsFrom(table: 'ev' | 'keyframe', from: number, to: number, limit: number): Row[] {
        const columns = { ev: 'ts, dp, val, sval, ack, src', keyframe: 'ts, dp, val, sval' }[table];
        const order = { ev: 'ts, rowid', keyframe: 'ts, dp' }[table];
        const sql = `SELECT ${columns} FROM ${table} WHERE ts >= ? AND ts <= ? ORDER BY ${order} LIMIT ?`;
        let rows: Row[] = [];
        this.scanWeeks(from, to + 1, false, db => {
            const found = db.prepare(sql).all(from, to, limit - rows.length);
            rows = rows.concat(found);
            if (rows.length < limit) {
                return true;
            }
            const last = toNumber(rows.at(-1)?.ts) ?? 0;
            // -1: no limit
            rows = rows.filter(row => toNumber(row.ts) !== last).concat(db.prepare(sql).all(last, last, -1));
            return false;
        });
        return rows;
    }

    /** The oldest events in `[from, to]`, see `readRowsFrom` */
    public readEventsFrom(from: number, to: number, limit: number): RecordedEvent[] {
        return this.readRowsFrom('ev', from, to, limit).map(rowToEvent);
    }

    /** The oldest rows of the keyframes in `[from, to]`, see `readRowsFrom` */
    public readKeyframeRowsFrom(from: number, to: number, limit: number): (KeyframeRow & { ts: number })[] {
        return this.readRowsFrom('keyframe', from, to, limit).map(row => ({
            ts: toNumber(row.ts) ?? 0,
            dp: toNumber(row.dp) ?? 0,
            val: toNumber(row.val),
            sval: toText(row.sval),
        }));
    }

    /** The oldest hours of the statistics in `[from, to]`: at least `limit` rows, the last hour is complete */
    public readStatHoursFrom(from: number, to: number, limit: number): StoredStatHour[] {
        const last = toNumber(
            this.metaDb
                .prepare('SELECT ts FROM stat_hour WHERE ts >= ? AND ts <= ? ORDER BY ts LIMIT 1 OFFSET ?')
                .get(from, to, limit - 1)?.ts,
        );
        return this.readStatHourRange(from, (last ?? to) + 1);
    }

    /** All datapoints with 5 minute aggregates */
    public aggregatedDps(): DpInfo[] {
        const ids = new Set<number>();
        this.scanWeeks(0, Infinity, false, db => {
            for (const row of db.prepare('SELECT DISTINCT dp FROM agg5').all()) {
                ids.add(toNumber(row.dp) ?? 0);
            }
            return true;
        });
        return [...ids].flatMap(id => this.dpsById.get(id) ?? []);
    }

    /** The keyframes in `[from, to)`, sorted by time */
    public readKeyframes(from: number, to: number): { ts: number; rows: KeyframeRow[] }[] {
        const keyframes: { ts: number; rows: KeyframeRow[] }[] = [];
        this.scanWeeks(from, to, false, db => {
            let current = null as { ts: number; rows: KeyframeRow[] } | null;
            const sql = 'SELECT ts, dp, val, sval FROM keyframe WHERE ts >= ? AND ts < ? ORDER BY ts';
            for (const row of db.prepare(sql).all(from, to)) {
                const ts = toNumber(row.ts) ?? 0;
                if (current?.ts !== ts) {
                    current = { ts, rows: [] };
                    keyframes.push(current);
                }
                current.rows.push({ dp: toNumber(row.dp) ?? 0, val: toNumber(row.val), sval: toText(row.sval) });
            }
            return true;
        });
        return keyframes;
    }

    /** The 5 minute aggregates of all datapoints with a start in `[from, to)`, sorted by time */
    public readAllAggregates(from: number, to: number): AggregateRow[] {
        const rows: AggregateRow[] = [];
        const sql = `SELECT ${COLUMNS.agg5} FROM agg5 WHERE ts >= ? AND ts < ? ORDER BY ts`;
        this.scanWeeks(from, to, false, db => {
            for (const row of db.prepare(sql).all(from, to)) {
                rows.push(rowToAggregate(row));
            }
            return true;
        });
        return rows;
    }

    /** Per datapoint the newest 5 minute aggregate with a start in `[from, to)` */
    public readLatestAggregates(from: number, to: number, filter?: EventFilter): AggregateRow[] {
        const latest = new Map<number, AggregateRow>();
        if (filtersAll(filter)) {
            return [];
        }
        const sql = `SELECT ${COLUMNS.agg5} FROM agg5 WHERE ts >= ? AND ts < ?${filterSql({ dps: filter?.dps })} ORDER BY ts`;
        this.scanWeeks(from, to, false, db => {
            for (const row of db.prepare(sql).all(from, to)) {
                const agg = rowToAggregate(row);
                latest.set(agg.dp, agg);
            }
            return true;
        });
        return [...latest.values()];
    }

    /** The number of events per interval of `step` ms in `[from, to)` */
    public countEventsByBucket(from: number, to: number, step: number, filter?: EventFilter): number[] {
        const counts = new Array<number>(Math.max(0, Math.ceil((to - from) / step))).fill(0);
        if (filtersAll(filter) || !counts.length) {
            return counts;
        }
        const sql = `SELECT CAST((ts - ?) / ? AS INTEGER) AS b, COUNT(*) AS n FROM ev WHERE ts >= ? AND ts < ?${filterSql(filter)} GROUP BY b`;
        this.scanWeeks(from, to, false, db => {
            for (const row of db.prepare(sql).all(from, step, from, to)) {
                const bucket = toNumber(row.b) ?? -1;
                if (bucket >= 0 && bucket < counts.length) {
                    counts[bucket] += toNumber(row.n) ?? 0;
                }
            }
            return true;
        });
        return counts;
    }

    /** The oldest recorded time (keyframe or event), `null` if nothing is recorded */
    public oldestTs(): number | null {
        let oldest: number | null = null;
        this.scanWeeks(0, Infinity, false, db => {
            for (const table of ['keyframe', 'ev']) {
                const ts = toNumber(db.prepare(`SELECT MIN(ts) AS ts FROM ${table}`).get()?.ts);
                if (ts !== null && (oldest === null || ts < oldest)) {
                    oldest = ts;
                }
            }
            return oldest === null;
        });
        return oldest;
    }

    /**
     * Deletes week files that lie completely before `now - days`, and trims the rows before that
     * point from the oldest remaining file, so that the retention is exact to the millisecond.
     */
    public retention(days: number, now: number = Date.now()): RetentionResult {
        const cutoff = now - days * DAY;
        const result: RetentionResult = { deletedFiles: [], trimmedRows: 0 };

        for (const file of this.listWeekFiles()) {
            if (file.end <= cutoff) {
                const open = this.weeks.get(file.key);
                if (open) {
                    open.db.close();
                    this.weeks.delete(file.key);
                }
                for (const suffix of ['', '-wal', '-shm']) {
                    const path = join(this.dataDir, file.fileName + suffix);
                    if (existsSync(path)) {
                        unlinkSync(path);
                    }
                }
                result.deletedFiles.push(file.fileName);
            } else if (file.start < cutoff) {
                this.withWeekFile(file, db => {
                    transaction(db, () => {
                        for (const table of ['ev', 'keyframe', 'agg5']) {
                            const r = db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(cutoff);
                            result.trimmedRows += Number(r.changes);
                        }
                    });
                });
            }
        }
        return result;
    }

    /** Size of all database files in bytes (including WAL files) */
    public sizeBytes(): number {
        if (!existsSync(this.dataDir)) {
            return 0;
        }
        let size = 0;
        for (const fileName of readdirSync(this.dataDir)) {
            if (/^(ev-|meta\.sqlite|runs\.sqlite)/.test(fileName)) {
                try {
                    size += statSync(join(this.dataDir, fileName)).size;
                } catch {
                    // deleted in the meantime
                }
            }
        }
        return size;
    }
}
