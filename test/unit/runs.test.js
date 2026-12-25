'use strict';

const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { AGG_INTERVAL } = require('../../build/lib/aggregator');
const { readPowerprint } = require('../../build/lib/powerprint');
const { buildRunDevices, isIgnored } = require('../../build/lib/run-devices');
const { RunService } = require('../../build/lib/run-service');
const { RunStore } = require('../../build/lib/run-store');
const { RunTracker, splitTime, STALE } = require('../../build/lib/run-tracker');
const { Storage } = require('../../build/lib/storage');
const { DpClass } = require('../../build/lib/types');

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** Local time, because runs are split at the local midnight */
const at = (day, hour, minute = 0) => new Date(2026, 10, day, hour, minute).getTime();
const T0 = at(16, 10);

const near = (actual, expected, tolerance = 0.01) =>
    assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not about ${expected}`);

function tracker(settings, price = 0.4) {
    const runs = [];
    const t = new RunTracker(
        { kind: 'power', threshold: 10, pause: 10 * MIN, min: MIN, coarseCounter: false, ...settings },
        { price: typeof price === 'function' ? price : () => price, onRun: run => runs.push(run) },
    );
    return { t, runs };
}

describe('runs: tracker', () => {
    it('dates the end back to the start of the pause and computes energy and cost', () => {
        const { t, runs } = tracker();
        t.onPower(T0, 0);
        t.onPower(T0 + 5 * MIN, 2000);
        t.onPower(T0 + 35 * MIN, 1);
        t.advance(T0 + 44 * MIN);
        assert.strictEqual(runs.length, 0);
        t.advance(T0 + 45 * MIN);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].start, T0 + 5 * MIN);
        assert.strictEqual(runs[0].end, T0 + 35 * MIN);
        near(runs[0].energy, 1000);
        near(runs[0].cost, 0.4);
        assert.strictEqual(runs[0].maxPower, 2000);
    });

    it('a shorter pause belongs to the run', () => {
        const { t, runs } = tracker();
        t.onPower(T0, 1000);
        t.onPower(T0 + 30 * MIN, 2);
        t.onPower(T0 + 39 * MIN, 500);
        t.onPower(T0 + 60 * MIN, 0);
        t.advance(T0 + 2 * HOUR);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].end - runs[0].start, HOUR);
        near(runs[0].energy, 500 + 0.3 + 175);
    });

    it('drops runs shorter than the minimum', () => {
        const { t, runs } = tracker();
        t.onPower(T0, 1000);
        t.onPower(T0 + 30_000, 0);
        assert.strictEqual(t.running, null);
        t.advance(T0 + HOUR);
        assert.strictEqual(runs.length, 0);
    });

    it('shows a running run, in a pause up to its beginning', () => {
        const { t } = tracker();
        t.onPower(T0, 1000);
        t.advance(T0 + 30 * MIN);
        assert.strictEqual(t.running.end, T0 + 30 * MIN);
        near(t.running.energy, 500);
        t.onPower(T0 + 30 * MIN, 0);
        t.advance(T0 + 35 * MIN);
        assert.strictEqual(t.running.end, T0 + 30 * MIN);
    });

    it('takes the counter if it fits to the power', () => {
        const run = (counter, coarseCounter = false) => {
            const { t, runs } = tracker({ coarseCounter });
            t.onCounter(T0 - MIN, 5000);
            t.onPower(T0, 1000);
            t.onCounter(T0 + 30 * MIN, 5000 + counter);
            t.onPower(T0 + HOUR, 0);
            t.advance(T0 + 2 * HOUR);
            return runs[0];
        };
        near(run(1100).energy, 1100);
        near(run(1100).cost, 0.44);
        // a counter that was updated for the first time in days
        near(run(9000).energy, 1000);
        // a counter that lags behind
        near(run(0).energy, 1000);
        near(run(1100, true).energy, 1100);
    });

    it('trusts the counter more than the 5 minute means of the recording', () => {
        for (const [approx, energy] of [
            [false, 1000],
            [true, 300],
        ]) {
            const { t, runs } = tracker();
            t.approx = approx;
            t.onCounter(T0 - MIN, 5000);
            t.onPower(T0, 1000);
            t.onCounter(T0 + 30 * MIN, 5300);
            t.onPower(T0 + HOUR, 0);
            t.advance(T0 + 2 * HOUR);
            near(runs[0].energy, energy);
        }
    });

    it('does not trust a coarse counter for small runs', () => {
        const { t, runs } = tracker({ coarseCounter: true });
        t.onCounter(T0 - MIN, 5000);
        t.onPower(T0, 60);
        t.onCounter(T0 + 30 * MIN, 5090);
        t.onPower(T0 + HOUR, 0);
        t.advance(T0 + 2 * HOUR);
        near(runs[0].energy, 60);
    });

    it('survives the reset of a counter', () => {
        const { t, runs } = tracker({ kind: 'switch', pause: 0, min: 0 });
        t.onCounter(T0, 5000);
        t.onActive(T0, true);
        t.onCounter(T0 + 10 * MIN, 5100);
        t.onCounter(T0 + 20 * MIN, 0);
        t.onCounter(T0 + 30 * MIN, 50);
        t.onActive(T0 + HOUR, false);
        near(runs[0].energy, 150);
        near(runs[0].cost, 0.06);
    });

    it('uses the price of the time; without a price there is no cost', () => {
        const dynamic = tracker({}, ts => (ts < T0 + 30 * MIN ? 0.2 : 0.6));
        dynamic.t.onPower(T0, 1000);
        dynamic.t.advance(T0 + 30 * MIN);
        dynamic.t.onPower(T0 + HOUR, 0);
        dynamic.t.advance(T0 + 2 * HOUR);
        near(dynamic.runs[0].cost, 0.4);

        const unknown = tracker({}, null);
        unknown.t.onPower(T0, 1000);
        unknown.t.onPower(T0 + HOUR, 0);
        unknown.t.advance(T0 + 2 * HOUR);
        near(unknown.runs[0].energy, 1000);
        assert.strictEqual(unknown.runs[0].cost, null);
    });

    it('a switch has a run without energy, even a short one', () => {
        const { t, runs } = tracker({ kind: 'switch', pause: 0, min: 0 });
        t.onActive(T0, false);
        t.onActive(T0 + MIN, true);
        t.onActive(T0 + 2 * MIN, true);
        t.onActive(T0 + 2 * MIN + 5000, false);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].end - runs[0].start, MIN + 5000);
        assert.strictEqual(runs[0].energy, null);
        assert.strictEqual(runs[0].cost, null);
    });

    it('a light with a measurement runs by its switch and has the energy of the power', () => {
        const { t, runs } = tracker({ kind: 'switch', pause: 0, min: 0 });
        t.onPower(T0, 0);
        t.onActive(T0, true);
        t.onPower(T0 + 1000, 6);
        t.onActive(T0 + HOUR, false);
        near(runs[0].energy, 6);
    });

    it('switching the plug off ends the consumption', () => {
        const { t, runs } = tracker();
        t.onActive(T0, true);
        t.onPower(T0, 1000);
        t.onActive(T0 + HOUR, false);
        t.advance(T0 + 5 * HOUR);
        near(runs[0].energy, 1000);
        assert.strictEqual(runs[0].end, T0 + HOUR);
    });

    it('a plug that is offline does not run for days', () => {
        const { t, runs } = tracker();
        t.onPower(T0, 1000);
        t.onPower(T0 + HOUR, 1000);
        t.advance(T0 + HOUR + STALE - 1);
        assert.ok(t.running);
        t.advance(T0 + 3 * DAY);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].end, T0 + HOUR);
        near(runs[0].energy, 1000);
        assert.strictEqual(t.running, null);
    });

    it('splits a run of several days at midnight, not a long evening', () => {
        assert.strictEqual(splitTime(at(16, 20)), at(18, 0));
        assert.strictEqual(splitTime(at(16, 0)), at(17, 0));
        const { t, runs } = tracker({ kind: 'switch', pause: 0, min: 0 });
        t.onPower(at(16, 20), 100);
        t.onActive(at(16, 20), true);
        t.onActive(at(19, 6), false);
        assert.deepStrictEqual(
            runs.map(r => [r.start, r.end, r.continued]),
            [
                [at(16, 20), at(18, 0), false],
                [at(18, 0), at(19, 0), true],
                [at(19, 0), at(19, 6), true],
            ],
        );
        near(
            runs.reduce((sum, r) => sum + r.energy, 0),
            5800,
        );
    });

    it('a gap ends a run by power, but not a light that is still on', () => {
        const power = tracker();
        power.t.onPower(T0, 1000);
        power.t.advance(T0 + HOUR);
        power.t.gap(T0 + HOUR, T0 + 3 * HOUR, null);
        power.t.onPower(T0 + 3 * HOUR, 1000);
        assert.strictEqual(power.runs[0].end, T0 + HOUR);
        assert.strictEqual(power.t.running, null);

        for (const on of [true, false]) {
            const light = tracker({ kind: 'switch', pause: 0, min: 0 });
            light.t.onPower(T0, 10);
            light.t.onActive(T0, true);
            light.t.gap(T0 + HOUR, T0 + 3 * HOUR, on);
            light.t.onPower(T0 + 3 * HOUR, on ? 10 : 0);
            light.t.onActive(T0 + 4 * HOUR, false);
            assert.strictEqual(light.runs.length, 1);
            assert.strictEqual(light.runs[0].end, on ? T0 + 4 * HOUR : T0 + HOUR);
            near(light.runs[0].energy, on ? 20 : 10);
        }
    });

    it('continues from its state as JSON', () => {
        const first = tracker();
        first.t.onPower(T0, 1000);
        first.t.advance(T0 + 30 * MIN);
        const runs = [];
        const second = new RunTracker(
            first.t.settings,
            { price: () => 0.4, onRun: r => runs.push(r) },
            JSON.parse(JSON.stringify(first.t.state)),
        );
        second.onPower(T0 + HOUR, 0);
        second.advance(T0 + 2 * HOUR);
        assert.strictEqual(runs[0].start, T0);
        near(runs[0].energy, 1000);
        near(runs[0].cost, 0.4);
    });
});

function dp(id, oid, extra) {
    return {
        id,
        oid,
        name: oid,
        room: null,
        func: null,
        role: 'state',
        unit: null,
        devType: null,
        category: null,
        cls: DpClass.Discrete,
        type: 'boolean',
        states: null,
        ...extra,
    };
}

const CONFIG = { threshold: 10, pause: 10, min: 1, rules: [] };
const WASHER = [
    dp(1, 'alias.0.washer.SET', { role: 'switch', category: 'sockets', room: 'Bath', func: 'Appliances' }),
    dp(2, 'alias.0.washer.POWER', {
        role: 'value.power',
        unit: 'W',
        type: 'number',
        category: 'energy',
        cls: DpClass.Aggregated,
        room: 'Bath',
        func: 'Appliances',
    }),
    dp(3, 'alias.0.washer.ENERGY', {
        role: 'value.energy.consumed',
        unit: 'kWh',
        type: 'number',
        category: 'energy',
        cls: DpClass.Aggregated,
        room: 'Bath',
        func: 'Appliances',
    }),
];

describe('runs: devices', () => {
    const build = (dps, objects = {}, config = {}) => buildRunDevices(dps, objects, 'de', { ...CONFIG, ...config });

    it('joins power, switch and counter of a channel', () => {
        const device = build(WASHER, {
            'alias.0.washer': { type: 'channel', common: { name: { en: 'Washer', de: 'Waschmaschine' } } },
        }).get('alias.0.washer');
        assert.strictEqual(device.name, 'Waschmaschine');
        assert.strictEqual(device.settings.kind, 'power');
        assert.deepStrictEqual(device.power, { dp: 2, factor: 1 });
        assert.deepStrictEqual(device.counter, { dp: 3, factor: 1000 });
        assert.deepStrictEqual(device.active, { dp: 1, factor: 1 });
        assert.strictEqual(device.settings.coarseCounter, true);
    });

    it('a light runs by its switch, not by the dimmer or the power', () => {
        const light = { room: 'Bath', category: 'light' };
        const device = build([
            dp(1, 'a.0.l.SET', { ...light, type: 'number', role: 'level.dimmer' }),
            dp(2, 'a.0.l.ON', { ...light, role: 'switch.light' }),
            dp(3, 'a.0.l.POWER', { room: 'Bath', category: 'energy', type: 'number', role: 'value.power', unit: 'W' }),
        ]).get('a.0.l');
        assert.strictEqual(device.settings.kind, 'switch');
        assert.strictEqual(device.active.dp, 2);
        assert.strictEqual(device.power.dp, 3);
    });

    it('needs a room or a function; leaves out sensors, solar and batteries', () => {
        const power = { type: 'number', role: 'value.power', unit: 'W', category: 'energy' };
        const devices = build([
            dp(1, 'a.0.none.POWER', power),
            dp(2, 'a.0.temp.ACTUAL', { room: 'Bath', type: 'number', role: 'value.temperature', category: 'climate' }),
            dp(3, 'victron.0.Dc.Pv.Power', { ...power, func: 'Energy' }),
            dp(4, 'bms.0.batteries.one.power', { ...power, func: 'Energy' }),
            dp(5, 'a.0.x.max', { ...power, func: 'Energy' }),
            dp(6, 'a.0.motion.ACTUAL', { room: 'Bath', role: 'sensor.motion', category: 'motion' }),
        ]);
        assert.deepStrictEqual([...devices.keys()], []);
    });

    it('joins the two channels of a HomeMatic plug, not the channels of a double relay', () => {
        const objects = { 'hm.0.A': { type: 'device', common: { name: 'Plug' } } };
        const room = { room: 'Bath' };
        const power = { ...room, type: 'number', role: 'value.power', unit: 'W', category: 'energy' };
        const relay = { ...room, role: 'switch', category: 'sockets' };
        const plug = build([dp(1, 'hm.0.A.3.STATE', relay), dp(2, 'hm.0.A.6.POWER', power)], objects);
        assert.deepStrictEqual([...plug.keys()], ['hm.0.A.3']);
        assert.strictEqual(plug.get('hm.0.A.3').power.dp, 2);
        const double = build(
            [1, 2].flatMap(i => [dp(i, `hm.0.A.${i}.STATE`, relay), dp(i + 2, `hm.0.A.${i}.POWER`, power)]),
            objects,
        );
        assert.deepStrictEqual([...double.keys()], ['hm.0.A.1', 'hm.0.A.2']);
    });

    it('applies the exceptions of the settings', () => {
        const rule = extra => ({ id: 'alias.0.washer', ignore: false, threshold: null, pause: null, ...extra });
        assert.strictEqual(build(WASHER, {}, { rules: [rule({ ignore: true })] }).size, 0);
        const device = build(WASHER, {}, { rules: [rule({ id: 'alias.0.washer.POWER', threshold: 3 })] }).get(
            'alias.0.washer',
        );
        assert.strictEqual(device.settings.threshold, 3);
        assert.strictEqual(device.settings.pause, 10 * MIN);
    });
});

describe('runs: service', () => {
    let dir;
    let storage;
    let store;
    let now;
    let values;
    let price;
    let startedAt;
    const log = { debug() {}, info() {}, warn() {}, error: e => assert.fail(e) };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-runs-'));
        storage = new Storage(dir);
        storage.open();
        now = at(17, 12);
        startedAt = now;
        values = new Map();
        price = { fixed: 0.4, id: '', factor: 1 };
    });

    afterEach(() => {
        store?.close();
        storage.close();
        rmSync(dir, { recursive: true, force: true });
    });

    function service() {
        store = new RunStore(dir);
        store.open();
        return new RunService(
            {
                log,
                storage: () => storage,
                value: id => values.get(id) ?? null,
                now: () => now,
                pause: () => Promise.resolve(),
            },
            store,
            price,
            startedAt,
        );
    }

    function record(definitions) {
        return definitions.map(({ id: _id, ...definition }) => storage.upsertDp(definition));
    }

    const devices = (dps, rules = []) => buildRunDevices(dps, {}, 'en', { ...CONFIG, rules });

    /** Hourly keyframes with fixed values in `[from, to]` */
    function keyframes(from, to, rows) {
        for (let ts = from; ts <= to; ts += HOUR) {
            storage.write([], { ts, rows: rows.map(([d, val]) => ({ dp: d.id, val, sval: null })) });
        }
    }

    const event = (d, ts, val) => ({ ts, dp: d.id, val, sval: null, ack: true, src: null });
    const agg = (d, ts, avg, last = avg) => ({ ts, dp: d.id, min: avg, max: avg, avg, last });

    /** One hour with 1200 W at 08:00 as 5 minute values, and hourly keyframes */
    function washing(power, plug, from = at(17, 6)) {
        const rows = [];
        for (let i = 0; i < 12; i++) {
            rows.push(agg(power, at(17, 8) + i * AGG_INTERVAL, 1200, i === 11 ? 0 : 1200));
        }
        storage.write([], undefined, rows);
        keyframes(from, at(17, 12), [
            [plug, 1],
            [power, 0],
        ]);
        values.set(power.id, 0);
        values.set(plug.id, 1);
    }

    it('computes the past from the recording, once', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        washing(power, plug);
        let runs = service();
        await runs.sync(devices([plug, power]));
        const check = answer => {
            assert.strictEqual(answer.runs.length, 1);
            assert.strictEqual(answer.runs[0].start, at(17, 8));
            assert.strictEqual(answer.runs[0].end, at(17, 9));
            assert.strictEqual(answer.runs[0].approx, true);
            near(answer.runs[0].energy, 1.2);
            near(answer.runs[0].cost, 0.48);
        };
        check(runs.getRuns({ start: at(17, 0) }, '€'));
        runs.close();
        now += MIN;
        startedAt = now;
        runs = service();
        await runs.sync(devices([plug, power]));
        check(runs.getRuns({ start: at(17, 0) }, '€'));
        runs.close();
    });

    it('a run that is on at the start continues with the live values', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        const rows = [];
        for (let ts = at(17, 11); ts < now; ts += AGG_INTERVAL) {
            rows.push(agg(power, ts, 1000));
        }
        storage.write([], undefined, rows);
        keyframes(at(17, 6), at(17, 12), [
            [plug, 1],
            [power, 0],
        ]);
        values.set(power.id, 1000);
        const runs = service();
        await runs.sync(devices([plug, power]));
        assert.strictEqual(runs.getDevices('€').devices[0].running, true);
        now += 30 * MIN;
        runs.onValue(power.id, now, 0);
        const running = runs.getRuns({}, '€');
        assert.strictEqual(running.runs[0].end, null);
        now += 10 * MIN;
        runs.tick();
        const answer = runs.getRuns({}, '€');
        assert.strictEqual(answer.runs.length, 1);
        assert.strictEqual(answer.runs[0].start, at(17, 11));
        assert.strictEqual(answer.runs[0].end, at(17, 12, 30));
        near(answer.runs[0].energy, 1.5);
        runs.close();
    });

    it('a restart continues a run, a long stop ends it', async () => {
        for (const [minutes, count] of [
            [2, 1],
            [40, 2],
        ]) {
            const [plug, power] = record(WASHER.slice(0, 2));
            const from = now;
            keyframes(now, now, [
                [plug, 1],
                [power, 1000],
            ]);
            values.set(power.id, 1000);
            let runs = service();
            await runs.sync(devices([plug, power]));
            now += 20 * MIN;
            runs.onValue(power.id, now, 1000);
            runs.close();
            now += minutes * MIN;
            startedAt = now;
            keyframes(now + 1000, now + 1000, [
                [plug, 1],
                [power, 1000],
            ]);
            now += 2000;
            runs = service();
            await runs.sync(devices([plug, power]));
            now += 20 * MIN;
            runs.onValue(power.id, now, 0);
            now += 20 * MIN;
            runs.tick();
            const found = runs.getRuns({ start: from }, '€').runs;
            assert.strictEqual(found.length, count, `${minutes} minutes`);
            if (count === 2) {
                assert.strictEqual(found[1].end, from + 20 * MIN);
                assert.strictEqual(found[0].start, startedAt);
            }
            runs.close();
            now += DAY;
            startedAt = now;
        }
    });

    it('finds the time in which the instance did not run in the recording', async () => {
        const [light] = record([dp(1, 'a.0.l.ON', { room: 'Bath', category: 'light', role: 'switch.light' })]);
        storage.write([event(light, at(17, 7, 30), 1)]);
        keyframes(at(17, 6), at(17, 6), [[light, 0]]);
        keyframes(at(17, 7), at(17, 7), [[light, 0]]);
        // stopped after 07:30, started again at 11:00: the light is off
        keyframes(at(17, 11), at(17, 12), [[light, 0]]);
        storage.write([event(light, at(17, 7, 50), 1)]);
        values.set(light.id, 0);
        const runs = service();
        await runs.sync(devices([light]));
        const [run] = runs.getRuns({ start: at(17, 0) }, '€').runs;
        assert.strictEqual(run.start, at(17, 7, 30));
        assert.strictEqual(run.end, at(17, 7, 50));
        runs.close();
    });

    it('a device with a negative power is no consumer, unless named in the settings', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        keyframes(at(17, 6), at(17, 12), [
            [plug, 1],
            [power, 100],
        ]);
        values.set(power.id, 100);
        let runs = service();
        await runs.sync(devices([plug, power]));
        assert.strictEqual(runs.getRuns({ start: at(17, 0) }, '€').total.running, 1);
        runs.onValue(power.id, now, -500);
        assert.strictEqual(runs.getRuns({ start: at(17, 0) }, '€').runs.length, 0);
        assert.deepStrictEqual(runs.getDevices('€').devices, []);
        runs.close();
        const rules = [{ id: 'alias.0.washer', ignore: false, threshold: null, pause: null }];
        runs = service();
        await runs.sync(devices([plug, power], rules));
        assert.strictEqual(runs.getDevices('€').devices.length, 1);
        runs.close();
    });

    it('filters by several rooms and functions and groups without counting twice', async () => {
        const light = (id, name, room, func) =>
            dp(id, `a.0.${name}.ON`, { name, room, func, category: 'light', role: 'switch.light' });
        const dps = record([
            light(1, 'one', 'Bath', 'Light'),
            light(2, 'two', 'Kitchen', 'Light, Decoration'),
            light(3, 'three', 'Bath, Hall', 'Decoration'),
            light(4, 'four', 'Cellar', null),
        ]);
        keyframes(at(17, 6), at(17, 12), []);
        storage.write(dps.flatMap(d => [event(d, at(17, 8), 1), event(d, at(17, 9), 0)]));
        const runs = service();
        await runs.sync(devices(dps));
        const get = request => runs.getRuns({ start: at(17, 0), ...request }, '€');
        assert.strictEqual(get({}).total.count, 4);
        assert.strictEqual(get({ room: ['bath', 'Kitchen'] }).total.count, 3);
        assert.strictEqual(get({ func: ['Decoration'] }).total.count, 2);
        assert.strictEqual(get({ room: ['Bath', 'Kitchen'], func: ['Light'] }).total.count, 2);
        assert.strictEqual(get({ device: 'a.0.four' }).runs[0].room, 'Cellar');
        const rooms = get({ groupBy: 'room' });
        assert.deepStrictEqual(Object.fromEntries(rooms.groups.map(g => [g.key, g.count])), {
            Bath: 2,
            Kitchen: 1,
            Hall: 1,
            Cellar: 1,
        });
        assert.strictEqual(rooms.total.count, 4);
        assert.strictEqual(rooms.total.duration, 4 * HOUR);
        assert.strictEqual(rooms.total.energy, null);
        assert.strictEqual(get({ groupBy: 'func' }).groups.find(g => g.key === '').count, 1);
        assert.deepStrictEqual(
            get({ groupBy: 'day' }).groups.map(g => [g.key, g.count]),
            [['2026-11-17', 4]],
        );
        const limited = get({ limit: 2, groupBy: 'device' });
        assert.strictEqual(limited.runs.length, 2);
        assert.strictEqual(limited.more, true);
        assert.strictEqual(limited.groups.length, 4);
        assert.throws(() => get({ groupBy: 'color' }), /groupBy/);
        runs.close();
    });

    it('takes the price of a state from the recording; a fixed price fills runs without a cost', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        const [tariff] = record([dp(9, 'tariff.0.price', { type: 'number', unit: 'ct/kWh' })]);
        washing(power, plug);
        price = { fixed: null, id: 'tariff.0.price', factor: 0.01 };
        storage.write([event(tariff, at(17, 7), 20), event(tariff, at(17, 8, 30), 40)]);
        let runs = service();
        await runs.sync(devices([plug, power]));
        near(runs.getRuns({ start: at(17, 0) }, '€').runs[0].cost, 0.6 * 0.2 + 0.6 * 0.4);

        price = { fixed: null, id: 'not.recorded', factor: 1 };
        runs.close();
        runs = service();
        await runs.sync(devices([plug, power]));
        await runs.rebuild();
        assert.strictEqual(runs.getRuns({ start: at(17, 0) }, '€').runs[0].cost, null);
        runs.close();

        price = { fixed: 0.5, id: '', factor: 1 };
        runs = service();
        near(runs.getRuns({ start: at(17, 0) }, '€').runs[0].cost, 0.6);
        runs.close();
    });

    it('a fixed price also counts for the energy before it was set, if the device still runs', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        keyframes(now, now, [
            [plug, 1],
            [power, 1000],
        ]);
        values.set(power.id, 1000);
        price = { fixed: null, id: '', factor: 1 };
        let runs = service();
        await runs.sync(devices([plug, power]));
        now += 30 * MIN;
        runs.onValue(power.id, now, 1000);
        assert.strictEqual(runs.getRuns({}, '€').runs[0].cost, null);
        runs.close();

        now += MIN;
        startedAt = now;
        price = { fixed: 0.5, id: '', factor: 1 };
        runs = service();
        await runs.sync(devices([plug, power]));
        now += 29 * MIN;
        runs.onValue(power.id, now, 0);
        now += 10 * MIN;
        runs.tick();
        const [run] = runs.getRuns({}, '€').runs;
        near(run.energy, 1);
        near(run.cost, 0.5);
        runs.close();
    });

    it('computes the recorded period anew with other settings and keeps the older runs', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        washing(power, plug);
        const runs = service();
        await runs.sync(devices([plug, power]));
        const old = {
            start: at(1, 8),
            end: at(1, 9),
            continued: false,
            energy: 1,
            cost: 1,
            maxPower: 1,
            approx: false,
        };
        store.save([{ dev: store.listDevices()[0].id, ...old }], []);
        const rules = [{ id: 'alias.0.washer', ignore: false, threshold: 2000, pause: null }];
        void runs.sync(devices([plug, power], rules));
        await runs.rebuild();
        const answer = runs.getRuns({ start: at(1, 0) }, '€');
        assert.deepStrictEqual(
            answer.runs.map(r => r.start),
            [at(1, 8)],
        );
        runs.close();
    });

    it('ends the run of a device that is not recorded anymore and keeps its runs', async () => {
        const [plug, power] = record(WASHER.slice(0, 2));
        keyframes(at(17, 11), at(17, 12), [
            [plug, 1],
            [power, 500],
        ]);
        values.set(power.id, 500);
        const runs = service();
        await runs.sync(devices([plug, power]));
        await runs.sync(new Map());
        const [run] = runs.getRuns({ start: at(17, 0) }, '€').runs;
        assert.strictEqual(run.end, now);
        const [device] = runs.getDevices('€').devices;
        assert.strictEqual(device.active, false);
        assert.strictEqual(device.running, false);
        runs.close();
    });

    describe('powerprint', () => {
        const KETTLE = 'powerprint.0.devices.kettle';
        const run = (start, end, energy = 100) => ({ start, end, energy, maxPower: 2000 });
        const kettle = (runs, running = null) => ({
            key: KETTLE,
            name: 'Kettle',
            room: null,
            func: null,
            runs,
            running,
        });
        const starts = (runs, extra) => runs.getRuns({ start: at(1, 0), ...extra }, '€').runs.map(r => r.start);

        it('takes over the runs with their costs, also without a room, and only once', () => {
            const runs = service();
            const list = [run(at(16, 8), at(16, 8, 5)), run(at(17, 8), at(17, 8, 5))];
            runs.importDevices('powerprint.0', at(16, 8, 5), [kettle(list)]);
            runs.importDevices('powerprint.0', at(16, 8, 5), [kettle(list)]);
            const answer = runs.getRuns({ start: at(1, 0), groupBy: 'device' }, '€');
            assert.strictEqual(answer.runs.length, 2);
            assert.strictEqual(answer.runs[0].estimated, true);
            near(answer.total.energy, 0.2);
            near(answer.total.cost, 0.08);
            assert.strictEqual(answer.groups[0].name, 'Kettle');
            const [device] = runs.getDevices('€').devices;
            assert.strictEqual(device.kind, 'estimated');
            assert.strictEqual(device.active, true);
            runs.close();
        });

        it('follows corrections, but keeps what powerprint has forgotten', () => {
            const runs = service();
            const long = run(at(16, 1), at(16, 20));
            const short = run(at(16, 2), at(16, 3));
            const old = run(at(10, 2), at(10, 3));
            const wrong = run(at(17, 8), at(17, 9));
            runs.importDevices('powerprint.0', old.end, [kettle([old, long, short, wrong])]);
            // forgotten in the order of the ends: `short` started later than `long`, but ended before
            runs.importDevices('powerprint.0', long.end, [kettle([long])]);
            assert.deepStrictEqual(starts(runs), [short.start, long.start, old.start]);
            runs.close();
        });

        it('removes the runs of a deleted device, not without any answer about the past', () => {
            const runs = service();
            const one = run(at(16, 8), at(16, 9));
            runs.importDevices('powerprint.0', one.end, [kettle([one])]);
            runs.importDevices('powerprint.0', null, []);
            assert.strictEqual(starts(runs).length, 1);
            runs.importDevices('powerprint.1', one.end, []);
            assert.strictEqual(starts(runs).length, 1);
            runs.importDevices('powerprint.0', one.end, []);
            assert.strictEqual(starts(runs).length, 0);
            runs.close();
        });

        it('keeps the cost of a known run when the price changes', () => {
            const one = run(at(16, 8), at(16, 9), 1000);
            let runs = service();
            runs.importDevices('powerprint.0', one.end, [kettle([one])]);
            runs.close();
            price = { fixed: 1, id: '', factor: 1 };
            runs = service();
            runs.importDevices('powerprint.0', one.end, [kettle([one, run(at(17, 8), at(17, 9), 1000)])]);
            const answer = runs.getRuns({ start: at(1, 0) }, '€');
            assert.deepStrictEqual(
                answer.runs.map(r => r.cost),
                [1, 0.4],
            );
            runs.close();
        });

        it('shows a running device until powerprint stops', () => {
            const runs = service();
            runs.importDevices('powerprint.0', null, [kettle([], { start: now - HOUR, power: 500 })]);
            const [open] = runs.getRuns({}, '€').runs;
            assert.strictEqual(open.end, null);
            near(open.energy, 0.5);
            near(open.cost, 0.2);
            assert.strictEqual(runs.getDevices('€').devices[0].running, true);
            runs.forgetImported('powerprint.0');
            assert.strictEqual(runs.getRuns({}, '€').runs.length, 0);
            runs.close();
        });

        it('keeps the imported runs when the others are computed anew', async () => {
            const runs = service();
            const one = run(at(16, 8), at(16, 9));
            runs.importDevices('powerprint.0', one.end, [kettle([one])]);
            keyframes(at(16, 1), at(16, 2), []);
            await runs.sync(new Map());
            await runs.rebuild();
            assert.deepStrictEqual(starts(runs), [one.start]);
            runs.close();
        });

        it('reads the answers of the instance', async () => {
            const all = [
                { start: 100, end: 900, power: 10, energy: 1, deviceId: 'kettle' },
                { start: 200, end: 300, power: 20, energy: 2 },
                { start: 500, end: 400, power: 20, energy: 2, deviceId: 'kettle' },
            ];
            const ask = (command, message) =>
                Promise.resolve(
                    command === 'getOverview'
                        ? { devices: [{ id: 'kettle', name: 'Kettle', on: true, lastStart: 950, power: 1000 }] }
                        : { runs: all.filter(r => !message.deviceId || r.deviceId === message.deviceId) },
                );
            assert.deepStrictEqual(await readPowerprint('powerprint.0', ask), {
                since: 300,
                devices: [
                    {
                        key: KETTLE,
                        name: 'Kettle',
                        runs: [{ start: 100, end: 900, energy: 1, maxPower: 10 }],
                        running: { start: 950, power: 1000 },
                    },
                ],
            });
            await assert.rejects(
                readPowerprint('powerprint.0', () => Promise.resolve({ error: 'busy' })),
                /busy/,
            );
        });

        it('has no second device for the recorded states and can be ignored', () => {
            const dps = [
                dp(1, `${KETTLE}.power`, { room: 'Kitchen', category: 'energy', unit: 'W', role: 'value.power' }),
            ];
            assert.strictEqual(buildRunDevices(dps, {}, 'en', { ...CONFIG, powerprint: true }).size, 0);
            const rule = id => [{ id, ignore: true, threshold: null, pause: null }];
            assert.ok(isIgnored(rule(KETTLE), KETTLE));
            assert.ok(isIgnored(rule(`${KETTLE}.power`), KETTLE));
            assert.ok(!isIgnored(rule('powerprint.0.devices.kettle2'), KETTLE));
        });
    });
});
