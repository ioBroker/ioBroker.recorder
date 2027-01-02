'use strict';

const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { readDailyValues, riseOf } = require('../../build/lib/day-query');
const { condenseDays, dayKey, dayStart } = require('../../build/lib/days');
const { hourOfWeek } = require('../../build/lib/stats');
const { Storage } = require('../../build/lib/storage');
const { DpClass } = require('../../build/lib/types');

const HOUR = 3_600_000;
const at = (month, day, hour = 0) => new Date(2026, month - 1, day, hour).getTime();

const definition = (oid, more = {}) => ({
    oid,
    name: oid,
    room: 'Keller',
    func: null,
    role: 'value',
    unit: null,
    devType: null,
    category: 'energy',
    cls: DpClass.Continuous,
    type: 'number',
    states: null,
    ...more,
});

describe('daily values', () => {
    let dir;
    let storage;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-dayquery-'));
        storage = new Storage(dir);
        storage.open();
    });

    afterEach(() => {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
    });

    /** Stores the days from `first` on; an item is [min, max, last] or `null` for a day without values */
    const store = (dp, first, days) => {
        storage.writeStatDays(
            days.flatMap((item, i) =>
                item
                    ? {
                          day: dayKey(dayStart(first, i)),
                          dp: dp.id,
                          min: item[0],
                          max: item[1],
                          avg: (item[0] + item[1]) / 2,
                          last: item[2],
                          onSec: 60.4,
                          changes: 3,
                          hours: 24,
                      }
                    : [],
            ),
        );
    };
    const uses = answer => answer.days.map(day => day.use);

    it('tells how much a reading rose each day', () => {
        const dp = storage.upsertDp(definition('a.0.energy', { unit: 'kWh' }), at(11, 20));
        store(dp, 20261120, [[100, 102, 102], [102, 105, 105], [105, 105, 105], null, null, [110, 112, 112]]);
        const answer = readDailyValues(storage, dp, { start: '2026-11-01', end: '2026-11-30' }, at(12, 24, 12));
        assert.deepStrictEqual(answer.days[0], {
            day: '2026-11-20',
            min: 100,
            max: 102,
            avg: 101,
            last: 102,
            // nothing is known from the day before
            use: 2,
            on: 60,
            changes: 3,
            hours: 24,
        });
        assert.deepStrictEqual(uses(answer), [2, 3, 0, 7]);
        // the rise since the 22nd
        assert.deepStrictEqual(
            answer.days.map(day => day.gap),
            [undefined, undefined, undefined, 3],
        );
        assert.deepStrictEqual(
            [answer.id, answer.kind, answer.type, answer.unit, answer.room, answer.first, answer.last],
            ['a.0.energy', 'counter', 'Number', 'kWh', 'Keller', '2026-11-20', '2026-12-23'],
        );
        // the reading before the period is known
        const part = readDailyValues(storage, dp, { start: '2026-11-25', end: '2026-11-25' }, at(12, 24, 12));
        assert.deepStrictEqual([part.days[0].use, part.days[0].gap], [7, 3]);
    });

    it('takes the days of a request as texts or times, and never the running day', () => {
        const dp = storage.upsertDp(definition('a.0.energy'), at(11, 1));
        store(
            dp,
            20261101,
            [...Array(54).keys()].map(i => [i, i + 1, i + 1]),
        );
        const now = at(12, 24, 0);
        const range = request => {
            const { days } = readDailyValues(storage, dp, request, now);
            return [days[0]?.day, days[days.length - 1]?.day, days.length];
        };
        assert.deepStrictEqual(range({}), ['2026-11-24', '2026-12-23', 30]);
        assert.deepStrictEqual(range({ start: '2026-12-20', end: '2026-12-31' }), ['2026-12-20', '2026-12-23', 4]);
        assert.deepStrictEqual(range({ start: at(12, 1, 23), end: at(12, 2, 1) }), ['2026-12-01', '2026-12-02', 2]);
        assert.deepStrictEqual(range({ start: '2020-01-01', end: '2026-11-02' }), ['2026-11-01', '2026-11-02', 2]);
        assert.deepStrictEqual(range({ start: '2027-01-01' }), [undefined, undefined, 0]);
        assert.deepStrictEqual(range({ start: '2026-12-05', end: '2026-12-01' }), [undefined, undefined, 0]);
        // not the default period without a hint
        assert.throws(() => range({ start: 'yesterday' }), /start is not a valid time: "yesterday"/);
        assert.throws(() => range({ end: '24.12.2026' }), /end is not a valid time/);
    });

    it('computes a day that is not condensed yet from its hours', async () => {
        const dp = storage.upsertDp(definition('a.0.temperature'), at(12, 20));
        const other = storage.upsertDp(definition('a.0.other'), at(12, 20));
        const rows = [];
        for (let ts = at(12, 20); ts < at(12, 23, 2); ts += HOUR) {
            const hour = new Date(ts).getHours();
            const row = { ts, how: hourOfWeek(ts), min: hour, max: hour + 2, avg: hour + 1, last: hour };
            rows.push({ ...row, dp: dp.id, onSec: 10, changes: 1, updates: 5, maxGap: 0 });
            rows.push({ ...row, dp: other.id, min: -99, onSec: 0, changes: 0, updates: 5, maxGap: 0 });
        }
        storage.writeStatHours(rows);
        const before = readDailyValues(storage, dp, {}, at(12, 23, 2)).days;
        assert.deepStrictEqual(
            before.map(day => [day.day, day.min, day.max, day.avg, day.last, day.on, day.changes, day.hours]),
            ['2026-12-20', '2026-12-21', '2026-12-22'].map(day => [day, 0, 25, 12.5, 23, 240, 24, 24]),
        );
        await condenseDays(
            storage,
            at(12, 23, 2),
            () => Promise.resolve(),
            () => false,
        );
        assert.deepStrictEqual(readDailyValues(storage, dp, {}, at(12, 23, 2)).days, before);
    });

    it('knows a reading that starts anew', () => {
        const row = (min, max, last) => ({ min, max, last });
        // a new meter
        assert.strictEqual(riseOf(1000, row(0, 1002, 5), false), 2 + 5);
        // a device that reports 0 for a moment
        assert.strictEqual(riseOf(1000, row(0, 1003, 1003), false), 3);
        // "energy today"
        assert.strictEqual(riseOf(4, row(0, 6, 6), true), 6);
        assert.strictEqual(riseOf(6, row(0, 6, 4), true), 4);
        // ... whose first value after midnight is above 0 already, or that still rose a bit after midnight
        assert.strictEqual(riseOf(20, row(0.8, 20.6, 20.6), true), 20.6);
        assert.strictEqual(riseOf(20, row(0.2, 20.5, 13), true), 0.5 + 13);
        assert.strictEqual(riseOf(12, row(0.2, 13.4, 13.39), true), 13.39);
        // ... that starts anew in the evening or at noon
        assert.strictEqual(riseOf(0, row(0, 1.3, 0), true), 1.3);
        assert.strictEqual(riseOf(0.25, row(0, 1.5, 0.5), true), 1.25 + 0.5);
        assert.strictEqual(riseOf(10, row(0, 20, 10), true), 10 + 10);
        // ... on the first day, and on a day without sun
        assert.strictEqual(riseOf(null, row(0, 1.3, 0), true), 1.3);
        assert.strictEqual(riseOf(0, row(0, 0, 0), true), 0);
        // a corrected reading
        assert.strictEqual(riseOf(1000, row(999.5, 1000, 999.5), false), -0.5);
        assert.strictEqual(riseOf(null, row(3, 8, 8), false), 5);
        assert.strictEqual(riseOf(5, row(null, null, null), false), null);

        const today = storage.upsertDp(definition('a.0.today', { unit: 'Wh' }), at(12, 1));
        // a washing machine: most days nothing
        const days = [0, 0, 1.2, 1.5, 0, 0, 0.8, 0, 2, 2.5];
        store(
            today,
            20261201,
            days.map((last, i) => [0, Math.max(last, days[i - 1] ?? 0), last]),
        );
        const answer = readDailyValues(storage, today, {}, at(12, 11, 5));
        assert.strictEqual(answer.kind, 'counter');
        assert.deepStrictEqual(uses(answer), days);

        // a solar system that starts anew at 21:50, one day without sun, then two days without data
        const solar = storage.upsertDp(definition('a.0.solar', { unit: 'kWh' }), at(12, 1));
        store(solar, 20261201, [1.25, 1.5, 0, 0.75, null, null, 1.5, 1].map(max => max === null ? null : [0, max, 0]));
        const sun = readDailyValues(storage, solar, {}, at(12, 9, 5));
        assert.strictEqual(sun.kind, 'counter');
        assert.deepStrictEqual(uses(sun), [1.25, 1.5, 0, 0.75, 1.5, 1]);
        assert.ok(sun.days.every(day => day.gap === undefined));
    });

    it('recognizes what the values of a datapoint are', () => {
        const kind = (more, days) => {
            const dp = storage.upsertDp(definition(`a.0.${Math.random()}`, more), at(12, 1));
            store(dp, 20261201, days);
            return readDailyValues(storage, dp, {}, at(12, 11, 5)).kind;
        };
        const rising = [...Array(10).keys()].map(i => [100 + i, 101 + i, 101 + i]);
        const waving = [...Array(10).keys()].map(i => [10, 20, i % 2 ? 12 : 18]);
        assert.strictEqual(kind({ unit: 'kWh' }, rising), 'counter');
        assert.strictEqual(kind({ unit: 'm³' }, rising), 'counter');
        assert.strictEqual(kind({ role: 'value.power.consumption' }, rising), 'counter');
        // the charge of a battery
        assert.strictEqual(kind({ unit: 'kWh' }, waving), 'level');
        // a tank from which seldom something is taken out, also one that is never used
        const still = [...Array(10).keys()].map(() => [250, 250, 250]);
        const tank = still.map((day, i) => (i < 6 ? day : [248, 248, 248]));
        assert.strictEqual(kind({ unit: 'l' }, tank), 'level');
        assert.strictEqual(kind({ unit: 'l', role: 'value.fill' }, still), 'level');
        assert.strictEqual(kind({ unit: 'l' }, still), 'counter');
        // a light that loses a bit of its reading with a restart
        const light = [100, 130, 129.6, 180, 210, 209.5, 240, 260, 259.7, 300].map(last => [last, last, last]);
        assert.strictEqual(kind({ unit: 'Wh', role: 'value.energy.consumed' }, light), 'counter');
        assert.strictEqual(kind({ unit: 'W', role: 'value.power' }, rising), 'level');
        assert.strictEqual(kind({ unit: '°C' }, waving), 'level');
        assert.strictEqual(kind({ type: 'boolean', category: 'sockets' }, waving), 'duration');
        assert.strictEqual(kind({ unit: '%', category: 'light' }, waving), 'duration');
    });
});
