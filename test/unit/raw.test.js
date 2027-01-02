'use strict';

const assert = require('node:assert');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const { listDatapoints, readRawEntries, MAX_RAW_ENTRIES } = require('../../build/lib/raw');
const { Storage } = require('../../build/lib/storage');
const { DpClass, SourceKind } = require('../../build/lib/types');

const MINUTE = 60_000;
const DAY = 86_400_000;
/** A Monday: a new week file starts here */
const MONDAY = Date.UTC(2026, 11, 14);

const definition = (oid, more = {}) => ({
    oid,
    name: oid,
    room: null,
    func: null,
    role: 'value',
    unit: null,
    devType: null,
    category: 'climate',
    cls: DpClass.Continuous,
    type: 'number',
    states: null,
    ...more,
});

describe('data browser', () => {
    let dir;
    let storage;
    const nothing = { events: [], aggregates: [] };

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-raw-'));
        storage = new Storage(dir);
        storage.open();
    });

    afterEach(() => {
        storage.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const event = (dp, ts, val, more = {}) => ({ ts, dp: dp.id, val, sval: null, ack: true, src: null, ...more });
    const interval = (dp, ts, avg) => ({ ts, dp: dp.id, min: avg - 1, max: avg + 1, avg, last: avg + 0.5 });
    const values = answer => answer.result.map(entry => entry.val);

    it('reads a datapoint page by page over several weeks, in both directions', () => {
        const dp = storage.upsertDp(definition('a.0.temperature'));
        const other = storage.upsertDp(definition('a.0.other'));
        const events = [];
        // three weeks, 10 values each; the last three are not written yet
        for (let i = 0; i < 30; i++) {
            events.push(event(dp, MONDAY + Math.floor(i / 10) * 7 * DAY + (i % 10) * MINUTE, i));
            events.push(event(other, MONDAY + i * MINUTE, 1000 + i));
        }
        const own = events.filter(e => e.dp === dp.id);
        const pending = { events: own.slice(27).concat(event(other, MONDAY, 5)), aggregates: [] };
        storage.write(events.filter(e => !pending.events.includes(e)));

        const all = [...Array(30).keys()];
        for (const limit of [1, 4, 7, 10, 30, 100]) {
            for (const sort of ['asc', 'desc']) {
                const expected = sort === 'asc' ? all : [...all].reverse();
                const pages = [];
                for (let offset = 0; offset < 30; offset += limit) {
                    const answer = readRawEntries(storage, dp, { limit, offset, sort }, pending);
                    assert.strictEqual(answer.total, 30);
                    assert.strictEqual(answer.intervals, 0);
                    assert.deepStrictEqual([answer.limit, answer.offset, answer.sort], [limit, offset, sort]);
                    // the same without counting
                    const fast = readRawEntries(storage, dp, { limit, offset, sort, noTotal: true }, pending);
                    assert.strictEqual(fast.total, undefined);
                    assert.deepStrictEqual(fast.result, answer.result);
                    pages.push(...values(answer));
                }
                assert.deepStrictEqual(pages, expected, `${sort} by ${limit}`);
            }
        }
        // behind the end
        assert.deepStrictEqual(readRawEntries(storage, dp, { offset: 30 }, pending).result, []);
        assert.strictEqual(readRawEntries(storage, dp, { offset: 30 }, pending).total, 30);
    });

    it('includes both ends of the period', () => {
        const dp = storage.upsertDp(definition('a.0.temperature'));
        storage.write([0, 1, 2, 3].map(i => event(dp, MONDAY + i * MINUTE, i)));
        const pending = { events: [event(dp, MONDAY + 4 * MINUTE, 4)], aggregates: [] };
        const read = request => values(readRawEntries(storage, dp, { sort: 'asc', ...request }, pending));
        assert.deepStrictEqual(read({ start: MONDAY + MINUTE, end: MONDAY + 3 * MINUTE }), [1, 2, 3]);
        assert.deepStrictEqual(read({ start: new Date(MONDAY + 3 * MINUTE).toISOString() }), [3, 4]);
        assert.deepStrictEqual(read({ end: MONDAY - 1 }), []);
        assert.deepStrictEqual(read({ start: MONDAY + 4 * MINUTE + 1 }), []);
        assert.deepStrictEqual(read({ start: null, end: '' }), [0, 1, 2, 3, 4]);
        assert.throws(() => read({ start: 'x' }), /start is not a valid time: "x"/);
    });

    it('can be read without large offsets, also with many entries at the same time', () => {
        const dp = storage.upsertDp(definition('a.0.temperature'));
        // 1, 2, 3 ... entries with the same time
        const events = [];
        for (let i = 0; events.length < 200; i++) {
            for (let n = 0; n <= i; n++) {
                events.push(event(dp, MONDAY + 6 * DAY + i * 90 * MINUTE, events.length));
            }
        }
        storage.write(events.slice(0, 180));
        const pending = { events: events.slice(180), aggregates: [] };
        const read = [];
        let request = { sort: 'asc', limit: 7, noTotal: true };
        for (;;) {
            const { result } = readRawEntries(storage, dp, request, pending);
            read.push(...result);
            if (result.length < 7) {
                break;
            }
            const start = read[read.length - 1].ts;
            request = { ...request, start, offset: read.filter(entry => entry.ts === start).length };
        }
        assert.deepStrictEqual(
            read.map(entry => entry.val),
            events.map(e => e.val),
        );
    });

    it('limits the entries of an answer', () => {
        const dp = storage.upsertDp(definition('a.0.temperature'));
        assert.strictEqual(readRawEntries(storage, dp, {}, nothing).limit, 100);
        assert.strictEqual(readRawEntries(storage, dp, {}, nothing).sort, 'desc');
        assert.strictEqual(readRawEntries(storage, dp, { limit: 1e9 }, nothing).limit, MAX_RAW_ENTRIES);
        assert.strictEqual(readRawEntries(storage, dp, { limit: -5, offset: -5 }, nothing).limit, 1);
        assert.strictEqual(readRawEntries(storage, dp, { limit: -5, offset: -5 }, nothing).offset, 0);
    });

    it('shows the 5 minute intervals of a high-frequency datapoint between its single values', () => {
        // classified as high-frequency later: it has both
        const dp = storage.upsertDp(definition('a.0.power', { unit: 'W', cls: DpClass.Aggregated }));
        storage.write(
            [event(dp, MONDAY, 1), event(dp, MONDAY + 7 * MINUTE, 2)],
            undefined,
            [interval(dp, MONDAY + 5 * MINUTE, 10), interval(dp, MONDAY + 10 * MINUTE, 20)],
        );
        const pending = { events: [], aggregates: [interval(dp, MONDAY + 15 * MINUTE, 30)] };
        const answer = readRawEntries(storage, dp, { sort: 'asc' }, pending);
        assert.deepStrictEqual(values(answer), [1, 10, 2, 20, 30]);
        assert.deepStrictEqual([answer.total, answer.intervals, answer.unit], [5, 3, 'W']);
        assert.deepStrictEqual(answer.result[1], { ts: MONDAY + 5 * MINUTE, val: 10, min: 9, max: 11, last: 10.5 });
        assert.deepStrictEqual(answer.result[4], { ts: MONDAY + 15 * MINUTE, val: 30, min: 29, max: 31, last: 30.5 });
        assert.deepStrictEqual(values(readRawEntries(storage, dp, { limit: 2, offset: 1 }, pending)), [20, 2]);
    });

    it('decodes the values and names who made the change', () => {
        const script = storage.getSourceId(
            'system.adapter.javascript.0',
            undefined,
            SourceKind.Script,
            'script.js.common.Light',
        );
        const user = storage.getSourceId('system.adapter.admin.0', 'system.user.admin', SourceKind.User);
        const light = storage.upsertDp(definition('a.0.light', { type: 'boolean' }));
        const mode = storage.upsertDp(definition('a.0.mode', { states: '{"0":"closed","2":"open"}' }));
        const json = storage.upsertDp(definition('a.0.json', { type: 'json' }));
        const text = '{"a":1}';
        storage.write([
            event(light, MONDAY, 1, { ack: false, src: script }),
            event(light, MONDAY + 1, null),
            event(mode, MONDAY, 2, { src: user }),
            event(json, MONDAY, null, { sval: JSON.stringify(text) }),
        ]);
        assert.deepStrictEqual(readRawEntries(storage, light, { sort: 'asc' }, nothing).result, [
            {
                ts: MONDAY,
                val: true,
                ack: false,
                from: 'system.adapter.javascript.0',
                c: 'script.js.common.Light',
                src: 'script',
            },
            { ts: MONDAY + 1, val: null, ack: true, src: 'system' },
        ]);
        const [entry] = readRawEntries(storage, mode, {}, nothing).result;
        assert.deepStrictEqual([entry.val, entry.text, entry.user], [2, 'open', 'system.user.admin']);
        const answer = readRawEntries(storage, json, { id: 'alias.target' }, nothing);
        assert.strictEqual(answer.result[0].val, text);
        assert.deepStrictEqual([answer.id, answer.type], ['alias.target', 'String']);
    });

    it('lists the datapoints with data, also the ones that are not recorded anymore', () => {
        const now = storage.upsertDp(definition('b.0.now', { type: 'string' }));
        const gone = storage.upsertDp(definition('a.0.goneText', { type: 'string' }));
        const power = storage.upsertDp(definition('a.0.gonePower'));
        storage.upsertDp(definition('a.0.goneEmpty', { type: 'json' }));
        storage.upsertDp(definition('a.0.goneNumber'));
        storage.write([event(gone, MONDAY, null, { sval: 'x' })], undefined, [interval(power, MONDAY, 3)]);
        storage.deactivateAllExcept(new Set([now.id]));

        const { success, result } = listDatapoints(storage);
        assert.strictEqual(success, true);
        assert.deepStrictEqual(
            result.map(dp => [dp.id, dp.type, dp.active, dp.values, dp.daily]),
            [
                // the daily statistics stay for years
                ['a.0.goneNumber', 'Number', false, false, true],
                ['a.0.gonePower', 'Number', false, true, true],
                ['a.0.goneText', 'String', false, true, false],
                ['b.0.now', 'String', true, true, false],
            ],
        );
    });
});
