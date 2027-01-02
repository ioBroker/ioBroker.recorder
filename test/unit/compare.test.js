'use strict';

const assert = require('node:assert');

const { addDays, compareDays, daysOf, otherPeriod, periodOf, shiftPeriod } = require('../../build/lib/compare');

/** The days from `first` on, with `use`, `on` and `avg` from `value(i)` */
const days = (first, count, value = () => 1, more = () => ({})) =>
    [...Array(count).keys()].map(i => ({
        day: addDays(first, i),
        min: value(i) - 1,
        max: value(i) + 1,
        avg: value(i),
        last: 0,
        use: value(i),
        on: value(i),
        changes: 0,
        hours: 24,
        ...more(i),
    }));

describe('comparison of periods', () => {
    it('knows the weeks, months and years', () => {
        assert.deepStrictEqual(periodOf('week', '2027-01-02'), { start: '2026-12-28', end: '2027-01-03' });
        assert.deepStrictEqual(periodOf('week', '2026-12-28'), { start: '2026-12-28', end: '2027-01-03' });
        assert.deepStrictEqual(periodOf('week', '2027-01-03'), { start: '2026-12-28', end: '2027-01-03' });
        assert.deepStrictEqual(periodOf('month', '2028-02-10'), { start: '2028-02-01', end: '2028-02-29' });
        assert.deepStrictEqual(periodOf('month', '2026-12-31'), { start: '2026-12-01', end: '2026-12-31' });
        assert.deepStrictEqual(periodOf('year', '2027-06-01'), { start: '2027-01-01', end: '2027-12-31' });
        assert.strictEqual(daysOf(periodOf('year', '2028-06-01')), 366);

        const month = periodOf('month', '2027-01-31');
        assert.deepStrictEqual(shiftPeriod('month', month, 1), { start: '2027-02-01', end: '2027-02-28' });
        assert.deepStrictEqual(shiftPeriod('month', month, -2), { start: '2026-11-01', end: '2026-11-30' });
        assert.deepStrictEqual(shiftPeriod('year', periodOf('year', '2028-02-29'), -1).end, '2027-12-31');
        assert.strictEqual(shiftPeriod('week', periodOf('week', '2027-01-02'), 1).start, '2027-01-04');
    });

    it('chooses the period to compare with', () => {
        const week = periodOf('week', '2027-12-25');
        const other = otherPeriod('week', week, 'year');
        // the same days of the week
        assert.deepStrictEqual(other, { start: '2026-12-21', end: '2026-12-27' });
        assert.strictEqual(otherPeriod('week', week, 'previous').start, '2027-12-13');
        const month = periodOf('month', '2027-01-15');
        assert.strictEqual(otherPeriod('month', month, 'year').start, '2026-01-01');
        assert.strictEqual(otherPeriod('month', month, 'previous').start, '2026-12-01');
        for (const compareWith of ['year', 'previous']) {
            assert.strictEqual(otherPeriod('year', periodOf('year', '2027-01-15'), compareWith).start, '2026-01-01');
        }
    });

    it('compares a month day by day', () => {
        const month = periodOf('month', '2027-02-01');
        const other = otherPeriod('month', month, 'previous');
        // until the 10th of February, and the whole January
        const values = [...days('2027-02-01', 10, () => 3), ...days('2027-01-01', 31, () => 2)];
        const result = compareDays('month', 'counter', month, other, values);
        assert.strictEqual(result.slots.length, 31);
        assert.deepStrictEqual(result.slots[9].current, { start: '2027-02-10', end: '2027-02-10' });
        assert.deepStrictEqual([result.slots[9].now.value, result.slots[9].before.value], [3, 2]);
        assert.deepStrictEqual([result.slots[10].now, result.slots[10].before.value], [null, 2]);
        // there is no 31st of February
        assert.strictEqual(result.slots[30].current, null);
        assert.strictEqual(result.slots[30].before.value, 2);

        assert.deepStrictEqual([result.now.value, result.now.days], [30, 10]);
        assert.deepStrictEqual([result.before.value, result.before.days], [62, 31]);
        // the same ten days
        assert.deepStrictEqual([result.both.now.value, result.both.before.value, result.both.now.days], [30, 20, 10]);
    });

    it('compares the months of two years', () => {
        const year = periodOf('year', '2027-01-01');
        const other = otherPeriod('year', year, 'year');
        // the recording started on the 17th of November 2026; 2027 is known until the 10th of December
        const values = [...days('2026-11-17', 45, () => 2), ...days('2027-01-01', 344, () => 1)];
        const result = compareDays('year', 'counter', year, other, values);
        assert.strictEqual(result.slots.length, 12);
        const [october, november, december] = result.slots.slice(9);
        assert.deepStrictEqual([october.now.value, october.before, october.partial], [31, null, false]);
        // only the 14 days both have, and the 10 of the running month
        assert.deepStrictEqual([november.now.value, november.before.value, november.partial], [14, 28, true]);
        assert.deepStrictEqual([december.now.value, december.before.value, december.partial], [10, 20, true]);
        assert.deepStrictEqual([result.now.days, result.before.days, result.both.now.days], [344, 45, 24]);
        assert.deepStrictEqual([result.both.now.value, result.both.before.value], [24, 48]);
    });

    it('does not mind the 29th of February', () => {
        const year = periodOf('year', '2028-01-01');
        const other = otherPeriod('year', year, 'year');
        const values = [...days('2027-01-01', 365), ...days('2028-01-01', 366)];
        const result = compareDays('year', 'duration', year, other, values);
        assert.deepStrictEqual([result.slots[1].now.value, result.slots[1].before.value], [29, 28]);
        assert.ok(result.slots.every(slot => !slot.partial));
        assert.strictEqual(result.both.now.days, 365);
    });

    it('weighs the means by the recorded hours and keeps the extremes', () => {
        const week = periodOf('week', '2027-01-11');
        const other = otherPeriod('week', week, 'previous');
        const values = days(
            '2027-01-11',
            3,
            i => [10, 20, 30][i],
            i => ({ hours: [24, 12, 12][i] }),
        );
        const { now, before, both, slots } = compareDays('week', 'level', week, other, values);
        assert.deepStrictEqual([now.value, now.min, now.max, now.days, now.hours], [17.5, 9, 31, 3, 48]);
        assert.deepStrictEqual([before, both], [null, null]);
        assert.strictEqual(slots.length, 7);
        assert.deepStrictEqual([slots[3].now, slots[0].before], [null, null]);
    });

    it('does not compare a rise over several days with the one of a day', () => {
        const week = periodOf('week', '2027-01-11');
        const other = otherPeriod('week', week, 'previous');
        const values = [
            ...days('2027-01-04', 7),
            // nothing on the 12th and the 13th
            ...days('2027-01-11', 7, i => (i === 3 ? 3 : 1), i => (i === 3 ? { gap: 3 } : {})).filter(
                (_day, i) => i !== 1 && i !== 2,
            ),
        ];
        const result = compareDays('week', 'counter', week, other, values);
        assert.deepStrictEqual([result.now.value, result.now.gap, result.slots[3].now.gap], [7, true, true]);
        assert.deepStrictEqual([result.both.now.value, result.both.before.value, result.both.now.days], [4, 4, 4]);
        // the time and the mean of that day are the ones of that day
        assert.strictEqual(compareDays('week', 'duration', week, other, values).both.now.days, 5);
    });

    it('leaves out what has no value', () => {
        const week = periodOf('week', '2027-01-11');
        const values = days('2027-01-11', 7, () => 1, i => (i < 5 ? { use: null, avg: null } : {}));
        const of = kind => compareDays('week', kind, week, otherPeriod('week', week, 'year'), values).now.days;
        assert.deepStrictEqual([of('counter'), of('level'), of('duration')], [2, 2, 7]);
    });
});
