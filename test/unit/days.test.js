'use strict';

const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { DEFAULT_ANOMALY_SETTINGS } = require('../../build/lib/anomaly');
const { condenseDays, dayKey, dayStart, trimHours } = require('../../build/lib/days');
const { AnomalyDetector } = require('../../build/lib/detector');
const { HourStats, hourOfWeek } = require('../../build/lib/stats');
const { Storage } = require('../../build/lib/storage');
const { DpClass } = require('../../build/lib/types');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (month, day, hour = 0) => new Date(2026, month - 1, day, hour).getTime();
const pause = () => Promise.resolve();
const running = () => false;

const row = (dp, ts, more = {}) => ({
    ts,
    dp,
    how: hourOfWeek(ts),
    min: 1,
    max: 3,
    avg: 2,
    last: 2,
    onSec: 3600,
    changes: 4,
    updates: 9,
    maxGap: 60_000,
    ...more,
});

describe('daily statistics', () => {
    let dir;
    let storage;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-days-'));
        storage = new Storage(dir);
        storage.open();
    });

    afterEach(() => {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
    });

    /** All hours from `from` to `to` */
    const hours = (dp, from, to, more) => {
        const rows = [];
        for (let ts = from; ts < to; ts += HOUR) {
            rows.push(row(dp, ts, more?.(ts)));
        }
        return rows;
    };

    it('names the days of the local calendar', () => {
        assert.strictEqual(dayKey(at(1, 2)), 20260102);
        assert.strictEqual(dayKey(at(12, 31, 23) + HOUR - 1), 20261231);
        assert.strictEqual(dayStart(20260102), at(1, 2));
        // the ends of a month and of a year
        assert.strictEqual(dayKey(dayStart(20261231, 1)), 20270101);
        assert.strictEqual(dayKey(dayStart(20260301, -1)), 20260228);
        // every day has a start, also the ones with 23 or 25 hours
        for (let ts = at(1, 1, 12); dayKey(ts) < 20270101; ts = dayStart(dayKey(ts), 1)) {
            const day = dayKey(ts);
            assert.strictEqual(dayKey(dayStart(day)), day);
            assert.strictEqual(dayKey(dayStart(day) - 1), dayKey(dayStart(day, -1)));
        }
    });

    it('condenses the hours of a day that is over', async () => {
        const values = ts => {
            const hour = new Date(ts).getHours();
            return { min: hour - 5, max: hour + 5, avg: hour, last: hour * 2, onSec: hour === 7 ? 600 : 0, changes: 1 };
        };
        storage.writeStatHours([
            ...hours(1, at(11, 20), at(11, 21, 3), values),
            // a text has no numbers, and a datapoint can be new
            ...hours(2, at(11, 20, 22), at(11, 21), () => ({ min: null, max: null, avg: null, last: null, onSec: 0 })),
            // the last hour had no value
            row(3, at(11, 20, 5), { last: 7 }),
            row(3, at(11, 20, 6), { min: null, max: null, avg: null, last: null }),
        ]);
        assert.strictEqual(await condenseDays(storage, at(11, 21, 3), pause, running), 1);
        assert.deepStrictEqual(storage.readStatDays(0, 99999999), [
            { day: 20261120, dp: 1, min: -5, max: 28, avg: 11.5, last: 46, onSec: 600, changes: 24, hours: 24 },
            { day: 20261120, dp: 2, min: null, max: null, avg: null, last: null, onSec: 0, changes: 8, hours: 2 },
            { day: 20261120, dp: 3, min: 1, max: 3, avg: 2, last: 7, onSec: 7200, changes: 8, hours: 2 },
        ]);
        assert.strictEqual(await condenseDays(storage, at(11, 21, 4), pause, running), 0, 'only once');
    });

    it('covers the days of the change of the clock completely', async () => {
        const [from, to] = [at(3, 1), at(11, 30)];
        storage.writeStatHours(hours(1, from, to));
        await condenseDays(storage, to, pause, running);
        const days = storage.readStatDays(0, 99999999);
        assert.strictEqual(days.length, 31 + 30 + 31 + 30 + 31 + 31 + 30 + 31 + 29);
        for (const { day, hours: n } of days) {
            // the clock changes by half an hour on Lord Howe Island
            const length = (dayStart(day, 1) - dayStart(day)) / HOUR;
            assert.ok(Math.abs(n - length) < 1, `${day}: ${n} of ${length} hours`);
        }
    });

    it('computes a day again if hours came later, and never from fewer hours', async () => {
        const [from, to] = [at(11, 20), at(11, 21)];
        storage.writeStatHours(hours(1, from, from + 10 * HOUR));
        await condenseDays(storage, to, pause, running);
        assert.strictEqual(storage.readStatDays(20261120, 20261120)[0].hours, 10);

        // the other host of a pair, or the recording, knows the rest
        storage.writeStatHours(hours(1, from + 10 * HOUR, to));
        assert.strictEqual(await condenseDays(storage, to, pause, running), 1);
        const [complete] = storage.readStatDays(20261120, 20261120);
        assert.strictEqual(complete.hours, 24);

        storage.writeStatDays([{ ...complete, max: 99, hours: 23 }]);
        storage.deleteStatHours(from + 12 * HOUR);
        assert.strictEqual(await condenseDays(storage, to, pause, running), 0);
        assert.deepStrictEqual(storage.readStatDays(20261120, 20261120), [complete]);
    });

    it('skips the time without statistics', async () => {
        // the clock of the computer was wrong at the start
        storage.writeStatHours([row(1, HOUR), ...hours(1, at(11, 20), at(11, 21))]);
        let pauses = 0;
        const counting = () => {
            pauses++;
            return Promise.resolve();
        };
        assert.strictEqual(await condenseDays(storage, at(11, 21), counting, running), 2);
        assert.ok(pauses < 20, `${pauses} pauses`);
    });

    it('deletes only whole days, and stops with the instance', async () => {
        storage.writeStatHours(hours(1, at(11, 1), at(11, 11)));
        assert.strictEqual(await trimHours(storage, at(11, 4, 3), pause, running), 72);
        assert.strictEqual(storage.nextStatHour(0), at(11, 4));
        let calls = 0;
        const stops = () => ++calls > 1;
        assert.strictEqual(await trimHours(storage, at(11, 10), pause, stops), null);
        assert.strictEqual(storage.countStatHours(0, at(11, 11)), 7 * 24 - 12);
        calls = 0;
        assert.strictEqual(await condenseDays(storage, at(11, 11), pause, stops), null);
        assert.strictEqual(storage.readStatDays(0, 99999999).length, 0, 'no half day');
    });

    describe('daily rebuild of the detector', () => {
        const NOW = at(12, 20, 3) + HOUR / 2;
        let errors;
        let dp;

        const detector = (more = {}) =>
            new AnomalyDetector(
                {
                    log: { debug() {}, info() {}, warn: assert.fail, error: text => errors.push(text) },
                    storage: () => storage,
                    datapoints: () => storage.listDps(),
                    value: () => null,
                    away: () => null,
                    outdoorTemperature: () => Promise.resolve(null),
                    notify: () => Promise.resolve(),
                    report: () => Promise.resolve(),
                    now: () => NOW,
                    pause,
                    ...more,
                },
                new HourStats(NOW),
                DEFAULT_ANOMALY_SETTINGS,
                true,
                'en',
            );

        beforeEach(() => {
            errors = [];
            dp = storage.upsertDp({
                oid: 'a.0.temp',
                name: 'temp',
                room: null,
                func: null,
                role: 'value.temperature',
                unit: '°C',
                devType: null,
                category: 'climate',
                cls: DpClass.Continuous,
                type: 'number',
                states: null,
            });
            // 100 days, as with the version that kept a year
            storage.writeStatHours(hours(dp.id, NOW - HOUR / 2 - 100 * DAY, NOW - HOUR));
        });

        it('keeps the hours the profiles need and the days of all of them', async () => {
            await detector().rebuild();
            assert.deepStrictEqual(errors, []);
            const first = dayStart(dayKey(NOW - 56 * DAY));
            assert.strictEqual(storage.nextStatHour(0), first);
            const days = storage.readStatDays(0, 99999999);
            assert.strictEqual(days.length, 100);
            assert.strictEqual(days.at(-1).day, 20261219);
            assert.ok(days.slice(1).every(day => day.hours >= 23));

            // the next day: one more, and nothing of the days before is lost
            const before = storage.readStatDays(0, 20261219);
            await detector({ now: () => NOW + DAY }).rebuild();
            assert.deepStrictEqual(storage.readStatDays(0, 20261219), before);
            assert.strictEqual(storage.readStatDays(0, 99999999).length, 101);
        });

        it('deletes days after 10 years and anomalies after one', async () => {
            const old = { dp: dp.id, min: 1, max: 1, avg: 1, last: 1, onSec: 0, changes: 0, hours: 24 };
            storage.writeStatDays([20161219, 20161220].map(day => ({ ...old, day })));
            for (const days of [364, 366]) {
                storage.insertAnomaly({
                    dp: dp.id,
                    rule: 'value',
                    ts: NOW - days * DAY,
                    endTs: NOW,
                    ackTs: null,
                    val: 1,
                    text: `${days}`,
                });
            }
            await detector().rebuild();
            assert.strictEqual(storage.readStatDays(0, 20200101)[0].day, 20161220);
            assert.deepStrictEqual(
                storage.readAnomalies(0, NOW, 'all', -1).map(({ text }) => text),
                ['364'],
            );
        });

        it('keeps the hours if the days cannot be stored', async () => {
            const first = storage.nextStatHour(0);
            storage.writeStatDays = () => {
                throw new Error('disk full');
            };
            await detector().rebuild();
            assert.deepStrictEqual(errors, ['Cannot compute the daily statistics: disk full']);
            assert.strictEqual(storage.nextStatHour(0), first);
        });
    });
});
