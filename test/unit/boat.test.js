'use strict';

const assert = require('node:assert');
const { computeSelection } = require('../../build/lib/selection');
const { categoryModes, isBoatValue, boatScopeOf } = require('../../build/lib/categories');
const {
    circleOf,
    normalize,
    shortDelta,
    circularRange,
    unwrapEntries,
    normalizeEntries,
    DEGREES,
    LONGITUDE,
} = require('../../build/lib/circular');
const { Aggregator, AGG_INTERVAL } = require('../../build/lib/aggregator');
const { HourStats } = require('../../build/lib/stats');
const { DayBuilder } = require('../../build/lib/days');
const { filterRuleFor, isSignificant } = require('../../build/lib/filter');
const { NO_ANOMALY_CATEGORIES } = require('../../build/lib/anomaly');

const HOUR = 3_600_000;

/** A boat (an NMEA 2000 gateway), a weather adapter, a phone tracker and a blind motor */
function createObjects() {
    const objects = {};
    const add = (id, type, common = {}) => (objects[id] = { _id: id, type, common: { name: id, ...common }, native: {} });
    const st = (id, role, type, extra = {}) => add(id, 'state', { role, type, read: true, write: false, ...extra });

    add('nmea.0.speed', 'channel');
    st('nmea.0.speed.speedWaterReferenced', 'value.speed.overwater', 'number', { unit: 'kn' });
    st('nmea.0.speed.speedWaterReferencedType', 'state', 'string');
    add('nmea.0.windData', 'channel');
    st('nmea.0.windData.windSpeedApparent', 'value.speed.wind', 'number', { unit: 'kn' });
    st('nmea.0.windData.windAngleApparent', 'value.direction.wind', 'number', { unit: '°' });
    st('nmea.0.windData.windSpeedTrue', 'value.speed.wind', 'number', { unit: 'kn' });
    st('nmea.0.windData.windAngleTrue', 'value.direction.wind', 'number', { unit: '°' });
    st('nmea.0.windData.reference', 'state', 'string');
    add('nmea.0.vesselHeading', 'channel');
    st('nmea.0.vesselHeading.heading', 'value.direction', 'number', { unit: '°' });
    add('nmea.0.positionRapidUpdate', 'channel');
    st('nmea.0.positionRapidUpdate.latitude', 'value.gps.latitude', 'number', { unit: '°' });
    st('nmea.0.positionRapidUpdate.longitude', 'value.gps.longitude', 'number', { unit: '°' });
    st('nmea.0.positionRapidUpdate.position', 'value.gps', 'string');
    add('nmea.0.waterDepth', 'channel');
    st('nmea.0.waterDepth.depth', 'value.depth', 'number', { unit: 'm' });
    add('nmea.0.engineParametersRapidUpdate', 'channel');
    st('nmea.0.engineParametersRapidUpdate.speed', 'state', 'number', { unit: 'rpm' });
    add('nmea.0.anchor', 'channel');
    st('nmea.0.anchor.latitude', 'value', 'number', { unit: '°' });

    add('openweathermap.0.forecast.current', 'channel');
    st('openweathermap.0.forecast.current.windSpeed', 'value.speed.wind', 'number', { unit: 'm/s' });
    st('openweathermap.0.forecast.current.windDirection', 'value.direction.wind', 'number', { unit: '°' });

    add('tracker.0.phone', 'device');
    st('tracker.0.phone.latitude', 'value.gps.latitude', 'number', { unit: '°' });
    st('tracker.0.phone.longitude', 'value.gps.longitude', 'number', { unit: '°' });

    st('motor.0.blind.direction', 'value.direction', 'number');

    st('alias.0.Boat.Depth', 'value.depth', 'number', { unit: 'm', alias: { id: 'signalk.0.depth' } });
    st('alias.0.Boat.Wind', 'value.speed.wind', 'number', { unit: 'kn', alias: { id: 'signalk.0.wind' } });
    st('alias.0.Garden.Wind', 'value.speed.wind', 'number', { unit: 'km/h', alias: { id: 'weather.0.wind' } });
    return objects;
}

function config(native = {}) {
    return {
        categories: categoryModes(native),
        requireEnum: false,
        includePatterns: [],
        excludePatterns: [],
        ownNamespace: 'recorder.0',
        lang: 'en',
    };
}

describe('boat and navigation', () => {
    it('records the instruments of a boat, and nothing of the weather, a phone or a motor', () => {
        const { selected } = computeSelection(createObjects(), config());
        const boat = [...selected.values()].filter(dp => dp.category === 'navigation').map(dp => dp.oid);
        assert.deepStrictEqual(boat.sort(), [
            'alias.0.Boat.Depth',
            'alias.0.Boat.Wind',
            'nmea.0.engineParametersRapidUpdate.speed',
            'nmea.0.positionRapidUpdate.latitude',
            'nmea.0.positionRapidUpdate.longitude',
            'nmea.0.speed.speedWaterReferenced',
            'nmea.0.vesselHeading.heading',
            'nmea.0.waterDepth.depth',
            'nmea.0.windData.windAngleApparent',
            'nmea.0.windData.windAngleTrue',
            'nmea.0.windData.windSpeedApparent',
            'nmea.0.windData.windSpeedTrue',
        ]);
        for (const id of [
            'nmea.0.speed.speedWaterReferencedType',
            'nmea.0.windData.reference',
            'nmea.0.positionRapidUpdate.position',
            'nmea.0.anchor.latitude',
            'openweathermap.0.forecast.current.windDirection',
            'tracker.0.phone.latitude',
            'motor.0.blind.direction',
            'alias.0.Garden.Wind',
        ]) {
            assert.strictEqual(selected.get(id)?.category === 'navigation', false, id);
        }
        assert.strictEqual(selected.get('nmea.0.vesselHeading.heading').reason, 'Role value.direction of a boat');
        assert.strictEqual(selected.get('nmea.0.engineParametersRapidUpdate.speed').reason, 'Unit rpm of a boat');
        assert.strictEqual(selected.get('nmea.0.waterDepth.depth').reason, 'Role value.depth');
    });

    it('can be switched off', () => {
        const { selected } = computeSelection(createObjects(), config({ catNavigation: 'off' }));
        assert.ok(![...selected.values()].some(dp => dp.category === 'navigation'));
        assert.strictEqual(categoryModes({}).navigation, 'on');
    });

    it('knows the scope and the values of a boat', () => {
        assert.strictEqual(boatScopeOf('nmea.0.windData.windAngle'), 'nmea.0');
        assert.strictEqual(boatScopeOf('alias.0.Boat.Depth'), 'alias.0.Boat');
        assert.strictEqual(boatScopeOf('alias.0.Depth'), 'alias.0');
        assert.ok(isBoatValue('value.direction.autopilot', '°', 'number'));
        assert.ok(isBoatValue('value.distance', 'nm', 'number'));
        assert.ok(isBoatValue('state', '1/min', 'number'));
        assert.ok(!isBoatValue('value.speed.wind', 'kn', 'string'));
        assert.ok(!isBoatValue('value.temperature', '°C', 'number'));
    });

    it('knows directions and longitudes', () => {
        assert.strictEqual(circleOf('value.direction.wind', '°'), DEGREES);
        assert.strictEqual(circleOf('value.nautical.course', '°'), DEGREES);
        assert.strictEqual(circleOf('value.gps.longitude', '°'), LONGITUDE);
        assert.strictEqual(circleOf('value.direction', ''), null);
        assert.strictEqual(circleOf('value.gps.latitude', '°'), null);
        assert.strictEqual(normalize(370, DEGREES), 10);
        assert.strictEqual(normalize(-10, DEGREES), 350);
        assert.strictEqual(normalize(190, LONGITUDE), -170);
        assert.strictEqual(shortDelta(350, 10, DEGREES), 20);
        assert.strictEqual(shortDelta(10, 350, DEGREES), -20);
        assert.strictEqual(shortDelta(179, -179, LONGITUDE), 2);
        assert.deepStrictEqual(circularRange(350, 370, DEGREES), { min: 350, max: 10 });
        assert.deepStrictEqual(circularRange(0, 400, DEGREES), { min: 0, max: 360 });

        const entries = [{ val: 350 }, { val: null }, { val: 10 }, { val: 30 }, { val: 350 }];
        unwrapEntries(entries, DEGREES);
        assert.deepStrictEqual(
            entries.map(e => e.val),
            [350, null, 370, 390, 350],
        );
        normalizeEntries(entries, DEGREES);
        assert.deepStrictEqual(
            entries.map(e => e.val),
            [350, null, 10, 30, 350],
        );
    });

    it('aggregates a direction the short way round', () => {
        const t0 = Date.UTC(2026, 10, 17, 12, 0);
        const agg = new Aggregator();
        agg.setCircle(1, DEGREES);
        agg.add(1, t0 + 1000, 350);
        agg.add(1, t0 + 2000, 10);
        agg.add(1, t0 + 3000, 20);
        agg.add(2, t0 + 1000, 350);
        agg.add(2, t0 + 2000, 10);
        const rows = agg.takeClosed(t0 + AGG_INTERVAL);
        const dir = rows.find(r => r.dp === 1);
        assert.ok(Math.abs(dir.avg - 20 / 3) < 1e-9, String(dir.avg));
        assert.strictEqual(dir.min, 350);
        assert.strictEqual(dir.max, 20);
        assert.strictEqual(dir.last, 20);
        // an ordinary number
        assert.strictEqual(rows.find(r => r.dp === 2).avg, 180);

        agg.remove(1);
        agg.add(1, t0 + AGG_INTERVAL + 1000, 350);
        agg.add(1, t0 + AGG_INTERVAL + 2000, 10);
        assert.strictEqual(agg.takeAll()[0].avg, 180);
    });

    it('computes the hourly mean of a direction the short way round', () => {
        const start = Date.UTC(2026, 10, 17, 12, 0);
        const stats = new HourStats(start);
        stats.setCircle(1, DEGREES);
        stats.init(1, 350, start, start);
        stats.update(1, start + HOUR / 2, 10, true);
        const [row] = stats.close(start + HOUR);
        assert.ok(Math.abs(row.avg) < 1e-9 || Math.abs(row.avg - 360) < 1e-9, String(row.avg));
        assert.strictEqual(row.min, 350);
        assert.strictEqual(row.max, 10);
        assert.strictEqual(row.last, 10);

        // the next hour starts on the circle again
        stats.update(1, start + HOUR + HOUR / 2, 30, true);
        const [next] = stats.close(start + 2 * HOUR);
        assert.ok(Math.abs(next.avg - 20) < 1e-9, String(next.avg));
        assert.strictEqual(next.min, 10);
        assert.strictEqual(next.max, 30);
    });

    it('computes the daily mean of a direction the short way round, without extremes', () => {
        const hour = (dp, avg) => ({ dp, min: avg - 5, max: avg + 5, avg, last: avg, onSec: 0, changes: 1 });
        const builder = new DayBuilder(20261117, new Map([[1, DEGREES]]));
        builder.add(hour(1, 350));
        builder.add(hour(1, 20));
        builder.add(hour(2, 350));
        builder.add(hour(2, 20));
        const rows = builder.rows();
        const dir = rows.find(r => r.dp === 1);
        assert.ok(Math.abs(dir.avg - 5) < 1e-9, String(dir.avg));
        assert.strictEqual(dir.min, null);
        assert.strictEqual(dir.max, null);
        const number = rows.find(r => r.dp === 2);
        assert.strictEqual(number.avg, 185);
        assert.strictEqual(number.min, 15);
    });

    it('filters directions, positions and speeds of a boat', () => {
        const wind = filterRuleFor({ role: 'value.direction.wind', unit: '°' });
        assert.strictEqual(wind.circle, DEGREES);
        assert.strictEqual(wind.deadband, 1);
        assert.ok(!isSignificant(wind, 359.5, 0.2));
        assert.ok(isSignificant(wind, 359, 1));
        // a motor: up, down, stop
        const motor = filterRuleFor({ role: 'value.direction' });
        assert.strictEqual(motor.circle, undefined);
        assert.ok(isSignificant(motor, -1, 0));

        const lat = filterRuleFor({ role: 'value.gps.latitude', unit: '°' });
        assert.strictEqual(lat.deadband, 0.0001);
        assert.ok(isSignificant(lat, 54.33, 54.3302));
        const lon = filterRuleFor({ role: 'value.gps.longitude', unit: '°' });
        assert.strictEqual(lon.circle, LONGITUDE);
        assert.ok(!isSignificant(lon, 179.99995, -179.99999));
        const stw = filterRuleFor({ role: 'value.speed.overwater', unit: 'kn' });
        assert.strictEqual(stw.deadband, 0.1);
        assert.ok(isSignificant(stw, 0.4, 0.5));
    });

    it('has no anomalies', () => {
        assert.ok(NO_ANOMALY_CATEGORIES.has('navigation'));
    });
});
