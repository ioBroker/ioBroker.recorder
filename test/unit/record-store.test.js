'use strict';

const assert = require('node:assert');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { AGG_INTERVAL } = require('../../build/lib/aggregator');
const { DEFAULT_ANOMALY_SETTINGS } = require('../../build/lib/anomaly');
const { condenseDays, dayKey, dayStart } = require('../../build/lib/days');
const { AnomalyDetector } = require('../../build/lib/detector');
const { RecorderStore } = require('../../build/lib/record-store');
const { claimDataDir } = require('../../build/lib/redundancy');
const { RunService } = require('../../build/lib/run-service');
const { RunStore } = require('../../build/lib/run-store');
const { HourStats } = require('../../build/lib/stats');
const { Storage } = require('../../build/lib/storage');
const { DpClass } = require('../../build/lib/types');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// a Wednesday; the week of the files changes some days later
const T0 = Date.UTC(2026, 10, 18, 10);

const definition = (oid, more = {}) => ({
    oid,
    name: oid,
    room: 'Bad',
    func: null,
    role: 'switch',
    unit: null,
    devType: null,
    category: 'light',
    cls: DpClass.Discrete,
    type: 'boolean',
    states: null,
    ...more,
});
const LAMP = definition('hue.0.lamp.on');
const TEXT = definition('info.0.text', { type: 'string' });
const POWER = definition('shelly.0.plug.power', { type: 'number', cls: DpClass.Aggregated, category: 'energy' });

/** One of the hosts with its own files */
class Host {
    constructor(dir, name, now) {
        this.dir = join(dir, name);
        this.now = now;
        this.storage = new Storage(this.dir);
        this.storage.open();
        this.buffer = [];
        this.stored = [];
        const log = { debug() {}, info() {}, warn: assert.fail, error: assert.fail };
        this.anomalies = new AnomalyDetector(
            {
                log,
                storage: () => this.storage,
                datapoints: () => this.storage.listDps(),
                value: () => null,
                away: () => null,
                outdoorTemperature: async () => null,
                notify: async () => {},
                report: async () => {},
                now: () => this.now,
                pause: async () => {},
            },
            new HourStats(now),
            DEFAULT_ANOMALY_SETTINGS,
            true,
            'en',
        );
        this.runStore = new RunStore(this.dir);
        this.runStore.open();
        this.runs = new RunService(
            {
                log,
                storage: () => this.storage,
                value: dp => this.value?.[dp] ?? null,
                now: () => this.now,
                pause: async () => {},
            },
            this.runStore,
            { fixed: 0.5, id: '', factor: 1 },
            now,
        );
        this.store = new RecorderStore({
            storage: () => this.storage,
            runs: () => this.runs,
            anomalies: () => this.anomalies,
            flush: () => {
                this.storage.write(this.buffer);
                this.buffer = [];
            },
            oldestPending: () => this.buffer[0]?.ts ?? null,
            isNew: () => false,
            onStored: what => this.stored.push(what),
            applyChange: async () => {},
            now: () => this.now,
        });
    }

    /** Record an event */
    event(oid, ts, val, { from = 'system.adapter.hue.0', user, c, ack = true, kind = 2 } = {}) {
        const dp = this.storage.getDp(oid);
        const text = dp.type === 'string';
        this.buffer.push({
            ts,
            dp: dp.id,
            val: text ? null : Number(val),
            sval: text ? val : null,
            ack,
            src: this.storage.getSourceId(from, user, kind, c),
        });
    }

    /** Everything that is recorded, with names instead of the own numbers */
    dump(from = 0, to = this.now + DAY) {
        this.store.host.flush();
        const { storage } = this;
        const oid = dp => storage.getDpById(dp).oid;
        const named = row => ({ ...row, dp: oid(row.dp) });
        const byKey = (a, b) => a.ts - b.ts || a.dp.localeCompare(b.dp);
        return {
            events: storage
                .readAllEvents(from, to)
                .map(row => ({ ...named(row), src: storage.getSource(row.src) }))
                .sort(byKey),
            aggregates: storage.readAllAggregates(from, to).map(named).sort(byKey),
            keyframes: storage.readKeyframes(from, to).map(({ ts, rows }) => ({
                ts,
                rows: rows.map(named).sort((a, b) => a.dp.localeCompare(b.dp)),
            })),
            statistics: storage.readStatHourRange(from, to).map(named).sort(byKey),
            days: storage.readStatDays(dayKey(from), dayKey(to)).map(({ day, ...row }) => named({ ...row, ts: day })).sort(byKey),
            anomalies: storage.readAnomalies(from, to, 'all', -1).map(({ id: _id, ...row }) => named(row)),
        };
    }

    close() {
        this.runs.close();
        this.storage.close();
    }
}

describe('redundant pair: recording', () => {
    let dir;
    let a;
    let b;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-pair-'));
        a = new Host(dir, 'a', T0 + 10 * DAY);
        b = new Host(dir, 'b', T0 + 10 * DAY);
    });

    afterEach(() => {
        a.close();
        b.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const json = value => JSON.parse(JSON.stringify(value));

    /** Do what js-controller does with everything one host is missing */
    async function sync(from, to, start = 0, end = from.now, limit = 3) {
        for (const series of json(await from.store.getSeries())) {
            for (let next = start; next <= end;) {
                const values = json(await from.store.read(series.id, next, end, limit));
                assert.ok(values.every(({ ts }, i) => ts >= next && ts <= end && (!i || ts >= values[i - 1].ts)));
                if (values.length) {
                    await to.store.write(series, values);
                }
                if (values.length < limit) {
                    break;
                }
                const last = values.at(-1).ts;
                next = last > next ? last : last + 1;
            }
        }
    }

    const stat = (dp, ts, more = {}) => ({
        ts,
        dp,
        how: 10,
        min: 0,
        max: 1,
        avg: 0.5,
        last: 1,
        onSec: 1800,
        changes: 2,
        updates: 4,
        maxGap: 900_000,
        ...more,
    });

    it('gives the other host everything', async () => {
        // the numbers of the datapoints are different
        b.storage.upsertDp(TEXT, T0);
        const [lamp, text, power] = [LAMP, TEXT, POWER].map(item => a.storage.upsertDp(item, T0));
        // seven at the same time, and the ones of two weeks
        for (let i = 0; i < 7; i++) {
            a.event(LAMP.oid, T0, i % 2, {
                user: 'system.user.anna',
                from: 'system.adapter.web.0',
                kind: 0,
                ack: false,
            });
        }
        for (let i = 1; i < 10; i++) {
            a.event(LAMP.oid, T0 + i * 12 * HOUR, i % 2);
            a.event(TEXT.oid, T0 + i * 12 * HOUR + 1, `text ${i}`, {
                from: 'system.adapter.javascript.0',
                kind: 1,
                c: 'script.js.a',
            });
            a.storage.write([], {
                ts: T0 + i * HOUR,
                rows: [lamp, text, power].map(({ id }) => ({ dp: id, val: i, sval: null })),
            });
            a.storage.write(
                [],
                undefined,
                [0, 1, 2].map(n => ({
                    ts: T0 + i * DAY + n * AGG_INTERVAL,
                    dp: power.id,
                    min: 1,
                    max: i,
                    avg: 2.5,
                    last: 3,
                })),
            );
            a.storage.writeStatHours([stat(lamp.id, T0 + i * HOUR), stat(power.id, T0 + i * HOUR)], i < 4);
        }
        a.storage.saveRates(new Map([[power.id, { perMin: 9, maxPerMin: 12, high: true, ts: T0 }]]));
        a.storage.insertAnomaly({
            dp: lamp.id,
            rule: 'long',
            ts: T0,
            endTs: T0 + HOUR,
            ackTs: null,
            val: 1,
            text: 'x',
        });
        a.storage.insertAnomaly({
            dp: lamp.id,
            rule: 'long',
            ts: T0 + DAY,
            endTs: null,
            ackTs: null,
            val: 1,
            text: 'y',
        });

        await condenseDays(a.storage, a.now, () => Promise.resolve(), () => false);
        // older than the hourly statistics
        const yearAgo = { min: 0, max: 5, avg: 2, last: 1, onSec: 10, changes: 3, hours: 24 };
        a.storage.writeStatDays([20251118, 20251119].map(day => ({ ...yearAgo, day, dp: power.id })));

        await sync(a, b);
        const all = a.dump();
        assert.deepStrictEqual(b.dump(), all);
        assert.ok(all.days.length >= 4);
        assert.strictEqual(all.events.length, 25);
        assert.strictEqual(all.aggregates.length, 27);
        assert.strictEqual(all.keyframes.length, 9);
        assert.deepStrictEqual(all.events[0].src, {
            from: 'system.adapter.web.0',
            user: 'system.user.anna',
            kind: 0,
            comment: null,
        });
        const adopted = b.storage.getDp(POWER.oid);
        assert.strictEqual(adopted.active, false, 'the selection decides what is recorded');
        assert.strictEqual(b.storage.loadRates().get(adopted.id).high, true);
        assert.deepStrictEqual(
            b.anomalies.open().map(({ text: t }) => t),
            ['y'],
        );
        assert.deepStrictEqual([...new Set(b.stored)], ['rates', 'events', 'statistics']);

        // nothing changes if it is done again, and nothing goes back
        await sync(a, b, 0, a.now, 5);
        await sync(b, a, 0, a.now, 1_000);
        assert.deepStrictEqual(b.dump(), all);
        assert.deepStrictEqual(a.dump(), all);
    });

    it('fills only the time a host was off', async () => {
        for (const host of [a, b]) {
            host.storage.upsertDp(LAMP, T0);
            host.storage.upsertDp(POWER, T0);
        }
        const at = minute => T0 + minute * MIN;
        const lampOf = host => host.storage.getDp(LAMP.oid).id;
        const powerOf = host => host.storage.getDp(POWER.oid).id;
        for (const host of [a, b]) {
            const isOn = minute => host === a || minute < 20 || minute > 50;
            for (const minute of [5, 15, 25, 35, 45, 55]) {
                isOn(minute) && host.event(LAMP.oid, at(minute), minute % 10 === 5);
            }
            // the interval in which the host was started is not complete
            const own = host === a ? 4 : 1;
            const rows = [15, 20, 45, 50, 55].filter(isOn).map(minute => ({
                ts: at(minute),
                dp: powerOf(host),
                min: minute === 50 ? own : 7,
                max: 7,
                avg: 7,
                last: 7,
            }));
            host.storage.write(
                [],
                { ts: at(host === a ? 60 : 60.01), rows: [{ dp: lampOf(host), val: 1, sval: null }] },
                rows,
            );
            host.storage.writeStatHours([stat(lampOf(host), T0, { changes: host === a ? 6 : 1 })]);
        }
        // only on one of the hosts, but outside of the time
        b.event(LAMP.oid, at(56), 0);
        a.event(LAMP.oid, at(10), 0);
        await sync(a, b, at(18), at(51));
        const { events, aggregates } = b.dump();
        assert.deepStrictEqual(
            events.map(({ ts }) => (ts - T0) / MIN),
            [5, 15, 25, 35, 45, 55, 56],
        );
        // the second part, as soon as the first hour is over
        assert.strictEqual(b.store.getCompleteFrom(), b.now + HOUR + MIN);
        await sync(a, b, at(51), at(61));
        const { keyframes, statistics, aggregates: complete } = b.dump();
        assert.deepStrictEqual(
            aggregates.map(({ ts }) => (ts - T0) / MIN),
            [15, 20, 45, 55],
        );
        assert.deepStrictEqual(
            complete.map(({ ts, min }) => [(ts - T0) / MIN, min]),
            [
                [15, 7],
                [20, 7],
                [45, 7],
                [50, 4],
                [55, 7],
            ],
        );
        assert.strictEqual(keyframes.length, 1, 'one per hour is enough');
        assert.strictEqual(statistics[0].changes, 6);
    });

    it('knows until when everything is written', () => {
        a.storage.upsertDp(LAMP, T0);
        assert.strictEqual(a.store.getStoredUntil(), a.now);
        a.event(LAMP.oid, a.now - 5_000, 1);
        assert.strictEqual(a.store.getStoredUntil(), a.now - 5_001);
    });

    it('the other host has detected an anomaly too', async () => {
        for (const host of [a, b]) {
            const { id: dp } = host.storage.upsertDp(LAMP, T0);
            host.anomalies.adopt({
                dp,
                rule: 'long',
                ts: a.now - (host === a ? 0 : 20_000),
                endTs: null,
                ackTs: null,
                val: 1,
                text: 'x',
            });
        }
        await sync(a, b);
        assert.strictEqual(b.storage.readAnomalies(0, b.now + 1).length, 1);
        const { id: dp } = b.storage.getDp(LAMP.oid);
        assert.strictEqual(await b.anomalies.ack({ dp, rule: 'cold' }), 0);
        assert.strictEqual(await b.anomalies.ack({ dp, rule: 'long' }), 1);
    });

    describe('runs', () => {
        const run = (start, end, more = {}) => ({
            start,
            end,
            continued: false,
            energy: 100,
            cost: 0.05,
            maxPower: 2000,
            approx: false,
            ...more,
        });
        const info = {
            key: 'shelly.0.plug',
            name: 'Plug',
            room: 'Bad',
            func: null,
            category: 'energy',
            kind: 'power',
            measured: true,
        };
        const read = host =>
            host.runStore
                .readRuns(0, host.now + 1)
                .reverse()
                .map(({ dev: _dev, ...rest }) => rest);

        it('replaces the parts of a run in which the host was off', async () => {
            const [devA, devB] = [a, b].map(host => host.runStore.upsertDevice(info));
            const at = hour => T0 + hour * HOUR;
            const whole = [
                run(at(0), at(1)),
                run(at(2), at(8)),
                run(at(10), at(11)),
                run(at(12), at(13), { energy: 7 }),
            ];
            a.runStore.save(
                whole.map(item => ({ dev: devA.id, ...item })),
                [],
            );
            // it was off from 4 to 6, and has measured a bit different
            const own = [
                run(at(0), at(1), { energy: 99 }),
                run(at(2), at(4)),
                run(at(6), at(8) + 10),
                run(at(10), at(11), { energy: 98 }),
            ];
            b.runStore.save(
                own.map(item => ({ dev: devB.id, ...item })),
                [],
            );
            await sync(a, b, at(4), at(6));
            assert.deepStrictEqual(read(b), [own[0], whole[1], own[3]]);
            // everything: own complete ones stay
            await sync(a, b);
            assert.deepStrictEqual(read(b), [own[0], whole[1], own[3], whole[3]]);
            assert.deepStrictEqual(read(a), whole);
        });

        it('goes on with a run that has started while the host was off', async () => {
            const device = {
                key: info.key,
                name: 'Plug',
                room: 'Bad',
                func: null,
                category: 'energy',
                power: null,
                active: null,
                counter: null,
                forced: false,
                settings: { kind: 'power', threshold: 10, pause: 15 * MIN, min: MIN, coarseCounter: false },
            };
            const start = a.now - 3 * HOUR;
            for (const host of [a, b]) {
                const { id } = host.storage.upsertDp(POWER, T0);
                host.now = start;
                device.power = { dp: id, factor: 1 };
                await host.runs.sync(new Map([[device.key, structuredClone(device)]]));
            }
            const feed = (host, val) => host.runs.onValue(host.storage.getDp(POWER.oid).id, host.now, val);
            // B is off in the first two hours
            for (let minute = 0; minute <= 180; minute++) {
                a.now = b.now = start + minute * MIN;
                feed(a, 1000);
                minute >= 120 && feed(b, 1000);
            }
            assert.strictEqual(b.runs.getRuns({ start: 0 }, '€').runs[0].start, start + 120 * MIN);
            b.value = { [b.storage.getDp(POWER.oid).id]: 1000 };
            await sync(a, b, start, start + 120 * MIN);
            for (const host of [a, b]) {
                host.now += 10 * MIN;
                feed(host, 0);
                host.now += 20 * MIN;
                host.runs.tick();
            }
            const [expected] = read(a);
            const [actual, ...others] = read(b);
            assert.deepStrictEqual(others, []);
            assert.strictEqual(actual.start, start);
            assert.strictEqual(actual.end, expected.end);
            assert.ok(Math.abs(actual.energy - expected.energy) < 1, `${actual.energy} instead of ${expected.energy}`);
            assert.strictEqual(actual.approx, false);
        });
    });
});

describe('redundant pair: files', () => {
    let dir;

    beforeEach(() => {
        dir = join(mkdtempSync(join(tmpdir(), 'recorder-files-')), 'recorder.0');
    });

    afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

    it('the slave does not use a copy of the files of the master', () => {
        mkdirSync(dir);
        writeFileSync(join(dir, 'meta.sqlite'), 'a copy');
        assert.strictEqual(claimDataDir(dir, '192.168.1.12', true), true);
        assert.deepStrictEqual(readdirSync(dir), ['host.json']);
        // from now on they are its own ones
        writeFileSync(join(dir, 'meta.sqlite'), 'own');
        assert.strictEqual(claimDataDir(dir, '192.168.1.12', true), false);
        assert.ok(existsSync(join(dir, 'meta.sqlite')));
    });

    it('the master keeps its files', () => {
        mkdirSync(dir);
        writeFileSync(join(dir, 'meta.sqlite'), 'own');
        assert.strictEqual(claimDataDir(dir, '192.168.1.11', false), false);
        assert.ok(existsSync(join(dir, 'meta.sqlite')));
        // copied to the other host while the instance only runs on the master
        assert.strictEqual(claimDataDir(dir, '192.168.1.12', true), true);
        assert.ok(!existsSync(join(dir, 'meta.sqlite')));
    });

    it('starts without files', () => {
        assert.strictEqual(claimDataDir(dir, '192.168.1.12', true), false);
        assert.deepStrictEqual(readdirSync(dir), ['host.json']);
    });
});
