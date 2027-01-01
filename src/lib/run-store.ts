import { join } from 'node:path';

import type { TrackedRun, TrackerState } from './run-tracker';
import type { RunKind } from './run-types';
import { openDatabase, toNumber, toText, transaction, type SqliteDatabase, type Row } from './sqlite';

export const RUNS_FILE = 'runs.sqlite';

const RUNS_VERSION = 1;
/**
 * A file of its own: the runs are kept for good, while everything else has a retention, and
 * `meta.sqlite` stays readable for versions of the adapter that know no runs.
 */
const RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS dev (
    id       INTEGER PRIMARY KEY,
    oid      TEXT UNIQUE NOT NULL,       -- channel or device
    name     TEXT,
    room     TEXT,                       -- several separated by commas, like dp.room
    func     TEXT,
    category TEXT,
    kind     TEXT,                       -- RunKind
    measured INTEGER,                    -- 1: power or counter known
    producer INTEGER DEFAULT 0,          -- 1: had a negative power (battery, grid): no consumer
    state    TEXT                        -- JSON of TrackerState, with the running run
);
CREATE TABLE IF NOT EXISTS run (
    id     INTEGER PRIMARY KEY,
    dev    INTEGER NOT NULL,
    start  INTEGER NOT NULL,             -- ms
    endTs  INTEGER NOT NULL,
    cont   INTEGER NOT NULL,             -- 1: continues the run before midnight
    energy REAL,                         -- Wh
    cost   REAL,
    max    REAL,                         -- W
    approx INTEGER NOT NULL              -- 1: computed from the recording
);
CREATE INDEX IF NOT EXISTS run_start ON run(start);
CREATE INDEX IF NOT EXISTS run_dev_start ON run(dev, start);
CREATE TABLE IF NOT EXISTS info (
    key TEXT PRIMARY KEY,
    val INTEGER
);
`;

/** What is known about a device */
export interface DeviceInfo {
    key: string;
    name: string;
    room: string | null;
    func: string | null;
    category: string | null;
    kind: RunKind;
    /** The energy of its runs is known */
    measured: boolean;
}

/** A device in the database */
export interface StoredDevice extends DeviceInfo {
    id: number;
    producer: boolean;
    state: TrackerState | null;
}

export interface StoredRun extends TrackedRun {
    /** `StoredDevice.id` */
    dev: number;
}

/** Both hosts of a redundant pair see the same run, but not exactly the same times */
export function isSameTime(a: number, b: number): boolean {
    return Math.abs(a - b) < 60_000;
}

function parseKind(text: string | null): RunKind {
    return text === 'power' || text === 'estimated' ? text : 'switch';
}

function parseState(text: string | null): TrackerState | null {
    if (!text) {
        return null;
    }
    try {
        return JSON.parse(text) as TrackerState;
    } catch {
        return null;
    }
}

function toRun(row: Row): StoredRun {
    return {
        dev: toNumber(row.dev) ?? 0,
        start: toNumber(row.start) ?? 0,
        end: toNumber(row.endTs) ?? 0,
        continued: toNumber(row.cont) === 1,
        energy: toNumber(row.energy),
        cost: toNumber(row.cost),
        maxPower: toNumber(row.max),
        approx: toNumber(row.approx) === 1,
    };
}

/** `runs.sqlite`: the devices and their finished runs */
export class RunStore {
    private db: SqliteDatabase | null = null;
    private readonly devices = new Map<string, StoredDevice>();

    public constructor(private readonly dataDir: string) {}

    public open(): void {
        const db = openDatabase(join(this.dataDir, RUNS_FILE));
        const version = toNumber(db.prepare('PRAGMA user_version').get()?.user_version) ?? 0;
        if (version > RUNS_VERSION) {
            db.close();
            throw new Error(`${RUNS_FILE} has schema version ${version}, but this adapter only knows ${RUNS_VERSION}`);
        }
        if (version < RUNS_VERSION) {
            transaction(db, () => {
                db.exec(RUNS_SCHEMA);
                db.exec(`PRAGMA user_version = ${RUNS_VERSION}`);
            });
        }
        this.db = db;
        for (const row of db.prepare('SELECT * FROM dev').all()) {
            const key = toText(row.oid) ?? '';
            this.devices.set(key, {
                id: toNumber(row.id) ?? 0,
                key,
                name: toText(row.name) ?? key,
                room: toText(row.room),
                func: toText(row.func),
                category: toText(row.category),
                kind: parseKind(toText(row.kind)),
                measured: toNumber(row.measured) === 1,
                producer: toNumber(row.producer) === 1,
                state: parseState(toText(row.state)),
            });
        }
    }

    public close(): void {
        this.db?.close();
        this.db = null;
    }

    private get database(): SqliteDatabase {
        if (!this.db) {
            throw new Error(`${RUNS_FILE} is not open`);
        }
        return this.db;
    }

    public getDevice(key: string): StoredDevice | undefined {
        return this.devices.get(key);
    }

    /** All devices that ever had runs */
    public listDevices(): StoredDevice[] {
        return [...this.devices.values()];
    }

    /** Creates a device or updates its name, room and function */
    public upsertDevice({ key: oid, ...attributes }: DeviceInfo): StoredDevice {
        const known = this.devices.get(oid);
        if (known) {
            const changed = (Object.keys(attributes) as (keyof typeof attributes)[]).some(
                key => known[key] !== attributes[key],
            );
            if (changed) {
                this.database
                    .prepare(
                        'UPDATE dev SET name = ?, room = ?, func = ?, category = ?, kind = ?, measured = ? WHERE id = ?',
                    )
                    .run(
                        attributes.name,
                        attributes.room,
                        attributes.func,
                        attributes.category,
                        attributes.kind,
                        attributes.measured ? 1 : 0,
                        known.id,
                    );
                Object.assign(known, attributes);
            }
            return known;
        }
        const result = this.database
            .prepare('INSERT INTO dev (oid, name, room, func, category, kind, measured) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(
                oid,
                attributes.name,
                attributes.room,
                attributes.func,
                attributes.category,
                attributes.kind,
                attributes.measured ? 1 : 0,
            );
        const stored: StoredDevice = {
            id: Number(result.lastInsertRowid),
            key: oid,
            ...attributes,
            producer: false,
            state: null,
        };
        this.devices.set(oid, stored);
        return stored;
    }

    /** Stores finished runs and the states of trackers in one transaction */
    public save(runs: StoredRun[], states: Iterable<[StoredDevice, TrackerState]>, alive?: number): void {
        const db = this.database;
        transaction(db, () => {
            this.insert(runs);
            const update = db.prepare('UPDATE dev SET state = ? WHERE id = ?');
            for (const [device, state] of states) {
                update.run(JSON.stringify(state), device.id);
                device.state = state;
            }
            if (alive !== undefined) {
                db.prepare("INSERT OR REPLACE INTO info (key, val) VALUES ('alive', ?)").run(alive);
            }
        });
    }

    private insert(runs: StoredRun[]): void {
        const insert = this.database.prepare(
            'INSERT INTO run (dev, start, endTs, cont, energy, cost, max, approx) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        );
        for (const run of runs) {
            insert.run(
                run.dev,
                run.start,
                run.end,
                run.continued ? 1 : 0,
                run.energy,
                run.cost,
                run.maxPower,
                run.approx ? 1 : 0,
            );
        }
    }

    /** Replaces the runs of a device that ended at `from` or later */
    public replaceRuns(device: StoredDevice, from: number, runs: StoredRun[]): void {
        const db = this.database;
        transaction(db, () => {
            db.prepare('DELETE FROM run WHERE dev = ? AND endTs >= ?').run(device.id, from);
            this.insert(runs);
        });
    }

    /** When the runs were last tracked; `null`: never */
    public alive(): number | null {
        return toNumber(this.database.prepare("SELECT val FROM info WHERE key = 'alive'").get()?.val);
    }

    /** The device produces or stores energy: it has no runs */
    public markProducer(device: StoredDevice): void {
        const db = this.database;
        transaction(db, () => {
            db.prepare('DELETE FROM run WHERE dev = ?').run(device.id);
            db.prepare('UPDATE dev SET producer = 1, state = NULL WHERE id = ?').run(device.id);
        });
        device.producer = true;
        device.state = null;
    }

    /** The runs that started in `[from, to)`, newest first */
    public readRuns(from: number, to: number, devices?: number[]): StoredRun[] {
        if (devices && !devices.length) {
            return [];
        }
        const where = devices ? ` AND dev IN (${devices.map(id => Math.floor(id)).join(',')})` : '';
        return this.database
            .prepare(
                `SELECT dev, start, endTs, cont, energy, cost, max, approx FROM run WHERE start >= ? AND start < ?${where} ORDER BY start DESC, id DESC`,
            )
            .all(from, to)
            .map(toRun);
    }

    /** The runs of a device that ended at `from` or later, oldest first */
    public readRunsEndedFrom(device: StoredDevice, from: number): StoredRun[] {
        return this.database
            .prepare('SELECT * FROM run WHERE dev = ? AND endTs >= ? ORDER BY start, endTs')
            .all(device.id, from)
            .map(toRun);
    }

    /** The runs that ended at `from` or later and started at `until` or before, in the order of their end */
    public readRunsBetween(from: number, until: number, limit: number): StoredRun[] {
        return this.database
            .prepare('SELECT * FROM run WHERE endTs >= ? AND start <= ? ORDER BY endTs, id LIMIT ?')
            .all(from, until, limit)
            .map(toRun);
    }

    /**
     * Stores runs of the other host of a redundant pair. They replace the ones that overlap with them, as this host only
     * knows a part of a run in which it was off
     *
     * @param runs the runs
     * @param states trackers of devices that run right now
     */
    public adoptRuns(runs: StoredRun[], states: [StoredDevice, TrackerState][]): void {
        const db = this.database;
        const read = db.prepare('SELECT * FROM run WHERE dev = ? AND start < ? AND endTs > ?');
        const remove = db.prepare('DELETE FROM run WHERE dev = ? AND start < ? AND endTs > ?');
        transaction(db, () => {
            for (const run of runs) {
                const isKnown = read
                    .all(run.dev, run.end, run.start)
                    .map(toRun)
                    .some(own => !own.approx && isSameTime(own.start, run.start) && isSameTime(own.end, run.end));
                if (!isKnown) {
                    remove.run(run.dev, run.end, run.start);
                    this.insert([run]);
                }
            }
            const update = db.prepare('UPDATE dev SET state = ? WHERE id = ?');
            for (const [device, state] of states) {
                if (state.run) {
                    remove.run(device.id, state.ts, state.run.start);
                }
                update.run(JSON.stringify(state), device.id);
                device.state = state;
            }
        });
    }

    /** The start of the oldest run */
    public first(): number | null {
        return toNumber(this.database.prepare('SELECT MIN(start) AS ts FROM run').get()?.ts);
    }

    /** The IDs of the devices with runs */
    public devicesWithRuns(): Set<number> {
        return new Set(
            this.database
                .prepare('SELECT DISTINCT dev FROM run')
                .all()
                .map(row => toNumber(row.dev) ?? 0),
        );
    }

    /** Runs recorded before a price was set get the fixed price; the number of them */
    public addPrice(price: number): number {
        return Number(
            this.database
                .prepare('UPDATE run SET cost = energy / 1000 * ? WHERE cost IS NULL AND energy IS NOT NULL')
                .run(price).changes,
        );
    }

    /**
     * Forgets the runs of the recorded period, so that they can be computed anew.
     *
     * @param from start of the recording
     * @returns end of the last remaining run per device: the new computation starts there
     */
    public reset(from: number): Map<number, number> {
        const db = this.database;
        const ends = new Map<number, number>();
        transaction(db, () => {
            // the runs of powerprint cannot be computed from the recording
            db.prepare(
                "DELETE FROM run WHERE start >= ? AND dev NOT IN (SELECT id FROM dev WHERE kind = 'estimated')",
            ).run(from);
            db.exec('UPDATE dev SET state = NULL, producer = 0');
            for (const row of db.prepare('SELECT dev, MAX(endTs) AS ts FROM run GROUP BY dev').all()) {
                ends.set(toNumber(row.dev) ?? 0, toNumber(row.ts) ?? 0);
            }
        });
        for (const device of this.devices.values()) {
            device.state = null;
            device.producer = false;
        }
        return ends;
    }
}
