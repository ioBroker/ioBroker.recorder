'use strict';

const assert = require('node:assert');
const { estimateSize, summaryText } = require('../../build/lib/preview');
const { DpClass } = require('../../build/lib/types');

const MB = 1_048_576;

describe('preview: size estimate', () => {
    const dps = (n, cls) => Array.from({ length: n }, (_, i) => ({ oid: `test.0.${cls}.${i}`, cls }));

    it('includes the statistics of every datapoint', () => {
        // nothing changes: only keyframes (35 bytes) and statistics (70 bytes) every hour, and 64 bytes every day
        const selected = dps(2000, DpClass.Discrete);
        const estimate = estimateSize(selected, new Map(selected.map(dp => [dp.oid, 0])), 30);
        assert.strictEqual(estimate.count, 2000);
        assert.strictEqual(estimate.measured, 2000);
        assert.strictEqual(estimate.mbPerMonth, Math.round((2000 * 30 * (24 * (35 + 70) + 64)) / MB));
        assert.strictEqual(estimate.mbRetention, Math.round((2000 * 24 * 30 * 35) / MB));
        // 8 weeks of statistics and the profile of the 168 hours of the week
        assert.strictEqual(estimate.mbStatistics, Math.round((2000 * (56 * 24 * 70 + 168 * 42)) / MB));
        assert.strictEqual(estimate.mbDaysPerYear, Math.round((2000 * 365 * 64) / MB));
    });

    it('keeps the statistics as long as they are needed, whatever the retention is', () => {
        const selected = dps(1000, DpClass.Continuous);
        const week = estimateSize(selected, new Map(), 7);
        const quarter = estimateSize(selected, new Map(), 90);
        assert.strictEqual(week.mbStatistics, quarter.mbStatistics);
        assert.strictEqual(week.mbDaysPerYear, quarter.mbDaysPerYear);
        assert.strictEqual(week.mbPerMonth, quarter.mbPerMonth);
        assert.ok(week.mbRetention * 12 < quarter.mbRetention);
    });

    it('says what the database grows to', () => {
        const estimate = {
            count: 2224,
            mbPerMonth: 400,
            mbRetention: 290,
            mbStatistics: 215,
            mbDaysPerYear: 50,
            measured: 0,
        };
        assert.strictEqual(
            summaryText(estimate, 30, 'de'),
            '2224 Datenpunkte, ca. 400 MB pro Monat. Größe ca. 505 MB: 290 MB Aufzeichnung (30 Tage) ' +
                'und 215 MB Statistik für die Anomalieerkennung (8 Wochen). ' +
                'Dazu ca. 50 MB Tageswerte pro Jahr (10 Jahre aufbewahrt)',
        );
        assert.match(summaryText(estimate, 30, 'en'), /^2224 states, about 400 MB per month\. Size about 505 MB/);
    });
});
