'use strict';

const assert = require('node:assert');
const { computeSelection, DeviceDetection, displayName, faithfulAliasTarget } = require('../../build/lib/selection');
const { categoryModes, isNegativeRole, categoryOfRole } = require('../../build/lib/categories');
const { DpClass } = require('../../build/lib/types');

/** A small installation: hm-rpc (device/channel/state), zigbee (device/state), stand-alone states, alias, enums */
function createObjects() {
    const objects = {};
    const add = (id, type, common = {}) => (objects[id] = { _id: id, type, common: { name: id, ...common }, native: {} });
    const st = (id, role, type, extra = {}) => add(id, 'state', { role, type, read: true, write: false, ...extra });

    add('hm-rpc.0.ABC', 'device');
    add('hm-rpc.0.ABC.0', 'channel', { role: 'maintenance' });
    st('hm-rpc.0.ABC.0.UNREACH', 'indicator.unreach', 'boolean');
    add('hm-rpc.0.ABC.1', 'channel', { role: 'blind' });
    st('hm-rpc.0.ABC.1.LEVEL', 'level.blind', 'number', { write: true, min: 0, max: 100, unit: '%' });
    st('hm-rpc.0.ABC.1.STOP', 'button.stop', 'boolean', { write: true, read: false });
    st('hm-rpc.0.ABC.1.WORKING', 'indicator.working', 'boolean');

    add('zigbee.0.lamp', 'device');
    st('zigbee.0.lamp.state', 'switch', 'boolean', { write: true });
    st('zigbee.0.lamp.brightness', 'level.dimmer', 'number', { write: true, min: 0, max: 100 });
    st('zigbee.0.lamp.load_power', 'value.power', 'number', { unit: 'W' });
    st('zigbee.0.lamp.link_quality', 'state', 'number');
    st('zigbee.0.lamp.available', 'indicator.reachable', 'boolean');

    add('zigbee.0.sensor', 'device');
    st('zigbee.0.sensor.temperature', 'value.temperature', 'number', { unit: '°C' });
    st('zigbee.0.sensor.battery', 'value.battery', 'number', { unit: '%' });

    add('zigbee.0.motion', 'device');
    st('zigbee.0.motion.occupancy', 'sensor.motion', 'boolean');

    st('0_userdata.0.kitchenLight', 'switch.light', 'boolean', { write: true });
    st('0_userdata.0.counter', 'state', 'number', { write: true });
    st('0_userdata.0.note', 'text', 'string', { write: true });

    add('alias.0.Living.Blind', 'channel', { role: 'blind' });
    st('alias.0.Living.Blind.SET', 'level.blind', 'number', {
        write: true,
        min: 0,
        max: 100,
        alias: { id: 'hm-rpc.0.ABC.1.LEVEL' },
    });

    st('recorder.0.info.eventsToday', 'value', 'number');
    st('system.adapter.admin.0.alive', 'indicator.state', 'boolean');

    add('enum.rooms.kitchen', 'enum', { name: { en: 'Kitchen', de: 'Küche' }, members: ['zigbee.0.lamp'] });
    add('enum.functions.light', 'enum', { name: 'Light', members: ['zigbee.0.lamp.brightness'] });
    return objects;
}

function config(overrides = {}) {
    return {
        categories: categoryModes(overrides.native || {}),
        requireEnum: false,
        includePatterns: [],
        excludePatterns: [],
        ownNamespace: 'recorder.0',
        lang: 'de',
        ...overrides,
    };
}

describe('selection', () => {
    it('selects devices by the type detector and drops technical states', () => {
        const { selected } = computeSelection(createObjects(), config());
        const ids = [...selected.keys()].sort();

        // blind: position yes, buttons and indicators no; the target is covered by the alias
        assert.ok(!selected.has('hm-rpc.0.ABC.1.STOP'));
        assert.ok(!selected.has('hm-rpc.0.ABC.1.WORKING'));
        assert.ok(!selected.has('hm-rpc.0.ABC.0.UNREACH'));
        assert.ok(selected.has('alias.0.Living.Blind.SET'), ids.join());
        assert.ok(!selected.has('hm-rpc.0.ABC.1.LEVEL'), 'alias target must be dropped');
        assert.strictEqual(selected.get('alias.0.Living.Blind.SET').category, 'shading');
        assert.ok(selected.get('alias.0.Living.Blind.SET').reason.includes('alias of hm-rpc.0.ABC.1.LEVEL'));

        // lamp
        assert.strictEqual(selected.get('zigbee.0.lamp.brightness').category, 'light');
        assert.strictEqual(selected.get('zigbee.0.lamp.load_power').category, 'energy');
        assert.strictEqual(selected.get('zigbee.0.lamp.load_power').cls, DpClass.Aggregated);
        assert.ok(selected.has('zigbee.0.lamp.state'));
        assert.ok(!selected.has('zigbee.0.lamp.link_quality'));
        assert.ok(!selected.has('zigbee.0.lamp.available'));

        // sensor
        assert.strictEqual(selected.get('zigbee.0.sensor.temperature').category, 'climate');
        assert.strictEqual(selected.get('zigbee.0.sensor.temperature').cls, DpClass.Continuous);
        assert.ok(!selected.has('zigbee.0.sensor.battery'));

        // stand-alone
        assert.strictEqual(selected.get('0_userdata.0.kitchenLight').category, 'light');
        assert.ok(!selected.has('0_userdata.0.counter'));
        assert.ok(!selected.has('0_userdata.0.note'));

        // never: own namespace, system
        assert.ok(!selected.has('recorder.0.info.eventsToday'));
        assert.ok(!selected.has('system.adapter.admin.0.alive'));
    });

    it('records both an alias that converts its value and its target', () => {
        const objects = createObjects();
        const st = (id, common) =>
            (objects[id] = {
                _id: id,
                type: 'state',
                common: { name: id, read: true, write: false, ...common },
                native: {},
            });
        // the sign turned round, as for a PV inverter that reports production negative
        st('alias.0.Energy.Lamp', {
            role: 'value.power',
            type: 'number',
            unit: 'W',
            alias: { id: 'zigbee.0.lamp.load_power', read: '-val' },
        });
        const { selected } = computeSelection(objects, config());
        assert.ok(selected.has('alias.0.Energy.Lamp'));
        assert.ok(selected.has('zigbee.0.lamp.load_power'), 'the target of a converting alias must stay');
        assert.ok(!selected.get('alias.0.Energy.Lamp').reason.includes('alias of'));
        // the faithful alias of the blind still replaces its target
        assert.ok(!selected.has('hm-rpc.0.ABC.1.LEVEL'));
    });

    it('drops a temperature in °F if the same temperature is recorded in °C', () => {
        const objects = createObjects();
        const add = (id, type, common = {}) =>
            (objects[id] = { _id: id, type, common: { name: id, ...common }, native: {} });
        const temp = (id, unit, extra = {}) =>
            add(id, 'state', { role: 'value.temperature', type: 'number', read: true, write: false, unit, ...extra });
        // Shelly Pro 4PM and the add-on of a Plus 2PM
        add('shelly.0.pro4pm', 'device');
        add('shelly.0.pro4pm.Relay0', 'channel');
        temp('shelly.0.pro4pm.Relay0.temperatureC', '°C');
        temp('shelly.0.pro4pm.Relay0.temperatureF', '°F');
        add('shelly.0.plus2pm', 'device');
        add('shelly.0.plus2pm.Ext', 'channel');
        temp('shelly.0.plus2pm.Ext.temperature100C', '°C');
        temp('shelly.0.plus2pm.Ext.temperature100F', '°F');
        temp('shelly.0.plus2pm.Ext.temperature101C', '°C');
        temp('shelly.0.plus2pm.Ext.temperature101F', '°F');
        // only in °F: stays
        temp('shelly.0.plus2pm.Ext.temperature102F', '°F');
        // a °F twin whose °C state is excluded stays
        temp('weather.0.current.temp_c', '°C');
        temp('weather.0.current.temp_f', '°F');
        // included by the user: stays
        temp('shelly.0.pro4pm.Relay1.temperatureC', '°C');
        temp('shelly.0.pro4pm.Relay1.temperatureF', '°F', {
            custom: { 'recorder.0': { enabled: true, mode: 'always' } },
        });

        const { selected, dropped } = computeSelection(objects, config({ excludePatterns: ['weather.0.current.temp_c'] }));
        for (const id of [
            'shelly.0.pro4pm.Relay0.temperatureC',
            'shelly.0.plus2pm.Ext.temperature100C',
            'shelly.0.plus2pm.Ext.temperature101C',
            'shelly.0.plus2pm.Ext.temperature102F',
            'weather.0.current.temp_f',
            'shelly.0.pro4pm.Relay1.temperatureF',
        ]) {
            assert.ok(selected.has(id), id);
        }
        for (const id of [
            'shelly.0.pro4pm.Relay0.temperatureF',
            'shelly.0.plus2pm.Ext.temperature100F',
            'shelly.0.plus2pm.Ext.temperature101F',
        ]) {
            assert.ok(!selected.has(id), id);
        }
        assert.strictEqual(dropped['°F of a recorded °C state'], 3);
    });

    it('drops a °F twin also if its °C state is replaced by an alias', () => {
        const objects = createObjects();
        const temp = (id, unit, extra = {}) =>
            (objects[id] = {
                _id: id,
                type: 'state',
                common: { name: id, role: 'value.temperature', type: 'number', read: true, unit, ...extra },
                native: {},
            });
        temp('shelly.0.plug.Relay0.temperatureC', '°C');
        temp('shelly.0.plug.Relay0.temperatureF', '°F');
        temp('alias.0.Plug.temperature', '°C', { alias: { id: 'shelly.0.plug.Relay0.temperatureC' } });
        const { selected } = computeSelection(objects, config());
        assert.ok(selected.has('alias.0.Plug.temperature'));
        assert.ok(!selected.has('shelly.0.plug.Relay0.temperatureC'));
        assert.ok(!selected.has('shelly.0.plug.Relay0.temperatureF'));
    });

    it('records duplicates only if an include rule names them without wildcard', () => {
        const objects = createObjects();
        const st = (id, unit, extra = {}) =>
            (objects[id] = {
                _id: id,
                type: 'state',
                common: { name: id, role: 'value.temperature', type: 'number', read: true, unit, ...extra },
                native: {},
            });
        const celsius = 'shelly.0.plug.Relay0.temperatureC';
        const fahrenheit = 'shelly.0.plug.Relay0.temperatureF';
        const target = 'hm-rpc.0.ABC.1.LEVEL';
        const alias = 'alias.0.Living.Blind.SET';
        st(celsius, '°C');
        st(fahrenheit, '°F');
        // found by no automatic level, only by an include rule
        st('0_userdata.0.raw', '', { role: 'state' });
        st('alias.0.raw', '', { role: 'state', alias: { id: '0_userdata.0.raw' } });
        const select = overrides => computeSelection(objects, config(overrides)).selected;

        // the exact ID is a choice, also for a state that the automatic levels find as well
        const named = select({ includePatterns: [` ${fahrenheit} `, target, '0_userdata.0.raw', 'alias.0.raw'] });
        for (const id of [celsius, fahrenheit, target, alias, '0_userdata.0.raw', 'alias.0.raw']) {
            assert.ok(named.has(id), id);
        }
        assert.ok(!named.get(alias).reason.includes('alias of'));

        // a wildcard is not, whether the automatic levels find the state or not
        for (const native of [{}, { catClimate: 'off' }]) {
            const wild = select({ native, includePatterns: ['shelly.0.*', 'hm-rpc.0.*', '0_userdata.0.*', 'alias.0.*'] });
            for (const id of [celsius, alias, 'alias.0.raw']) {
                assert.ok(wild.has(id), id);
            }
            for (const id of [fahrenheit, target, '0_userdata.0.raw']) {
                assert.ok(!wild.has(id), id);
            }
        }

        // exclude wins over include
        assert.ok(!select({ includePatterns: [fahrenheit], excludePatterns: ['*.temperatureF'] }).has(fahrenheit));
    });

    it('takes an alias as a copy of its target only if js-controller passes the value on unchanged', () => {
        const objects = {
            'a.0.level': { type: 'state', common: { type: 'number', unit: '%', min: 0, max: 100 } },
            'a.0.raw': { type: 'state', common: { type: 'number', min: 0, max: 255 } },
            'a.0.power': { type: 'state', common: { type: 'number', unit: 'W' } },
            'a.0.powers': { type: 'state', common: { type: 'array' } },
            'a.0.text': { type: 'state', common: { type: 'string' } },
        };
        const alias = common => ({
            type: 'state',
            common: { name: 'x', role: 'state', read: true, write: false, ...common },
        });
        const target = common => faithfulAliasTarget(alias(common), objects);

        assert.strictEqual(target({ type: 'number', unit: 'W', alias: { id: 'a.0.power' } }), 'a.0.power');
        assert.strictEqual(
            target({ type: 'number', unit: 'W', alias: { id: { read: 'a.0.power', write: 'a.0.x' } } }),
            'a.0.power',
        );
        assert.strictEqual(target({ type: 'mixed', alias: { id: 'a.0.text' } }), 'a.0.text');
        // read function
        assert.strictEqual(target({ type: 'number', alias: { id: 'a.0.power', read: '-val' } }), null);
        assert.strictEqual(target({ type: 'number', alias: { id: 'a.0.powers', read: 'val[2]' } }), null);
        // converted to the type of the alias
        assert.strictEqual(target({ type: 'boolean', alias: { id: 'a.0.power' } }), null);
        assert.strictEqual(target({ type: 'number', alias: { id: 'a.0.text' } }), null);
        // scaled to or from %; 0..100 leaves the value as it is
        assert.strictEqual(target({ type: 'number', unit: '%', alias: { id: 'a.0.raw' } }), null);
        assert.strictEqual(target({ type: 'number', min: 0, max: 255, alias: { id: 'a.0.level' } }), null);
        assert.strictEqual(target({ type: 'number', min: 0, max: 100, alias: { id: 'a.0.level' } }), 'a.0.level');
        assert.strictEqual(
            target({ type: 'number', unit: '%', min: 0, max: 255, alias: { id: 'a.0.level' } }),
            'a.0.level',
        );
        // no alias, or a target that does not exist
        assert.strictEqual(target({ type: 'number' }), null);
        assert.strictEqual(target({ type: 'number', alias: { id: 'a.0.missing' } }), null);
    });

    it('does not take the settings of adapters for devices', () => {
        const objects = {};
        const add = (id, type, common = {}) =>
            (objects[id] = { _id: id, type, common: { name: id, ...common }, native: {} });
        const sw = { role: 'switch', type: 'boolean', read: true, write: true };
        add('javascript.0.scriptEnabled', 'channel');
        add('javascript.0.scriptEnabled.Light', 'folder');
        add('javascript.0.scriptEnabled.Light.Hall', 'state', { ...sw, role: 'switch.active' });
        add('javascript.0.scriptEnabled.Alarm', 'state', { ...sw, role: 'switch.active' });
        add('javascript.0.light', 'state', { ...sw, role: 'switch.light' });
        const plug = 'alexa2.0.Smart-Home-Devices.plug';
        add(plug, 'channel');
        add(`${plug}.#includeInAllQuery`, 'state', sw);
        add(`${plug}.powerState`, 'state', sw);

        const result = computeSelection(objects, config());
        // the detector took #includeInAllQuery for the switch of the plug and missed powerState
        assert.deepStrictEqual([...result.selected.keys()].sort(), [`${plug}.powerState`, 'javascript.0.light']);
        assert.strictEqual(result.selected.get(`${plug}.powerState`).category, 'sockets');
        assert.strictEqual(result.dropped['setting of an adapter'], 3);

        // an incremental update does not find them either
        const detection = new DeviceDetection('recorder.0');
        const keys = Object.keys(objects).sort();
        detection.updateSync(objects, keys);
        detection.invalidate('javascript.0.scriptEnabled.Alarm');
        detection.invalidate(`${plug}.#includeInAllQuery`);
        assert.deepStrictEqual(
            [...computeSelection(objects, config(), detection.updateSync(objects, keys), keys).selected.keys()].sort(),
            [`${plug}.powerState`, 'javascript.0.light'],
        );

        // on request they are recorded
        const wanted = computeSelection(objects, config({ includePatterns: ['javascript.0.scriptEnabled.*'] }));
        assert.ok(wanted.selected.has('javascript.0.scriptEnabled.Light.Hall'));
    });

    it('leaves out weather forecasts, but not the current weather', () => {
        const objects = {};
        const add = (id, type, common = {}) =>
            (objects[id] = { _id: id, type, common: { name: id, ...common }, native: {} });
        const value = (id, role, unit) => add(id, 'state', { role, type: 'number', unit, read: true, write: false });
        const weather = (id, suffix = '') => {
            add(id, 'channel');
            add(`${id}.icon`, 'state', { role: 'weather.icon', type: 'string', read: true, write: false });
            value(`${id}.temperature`, `value.temperature${suffix}`, '°C');
            value(`${id}.humidity`, `value.humidity${suffix}`, '%');
        };
        // daswetter
        const day = 'daswetter.0.location_1.ForecastDaily.Day_1';
        add(day, 'channel');
        add(`${day}.symbol_URL`, 'state', { role: 'weather.icon.forecast.0', type: 'string', read: true });
        value(`${day}.Temperature_Min`, 'value.temperature.min.forecast.0', '°C');
        value(`${day}.Temperature_Max`, 'value.temperature.max.forecast.0', '°C');
        value(`${day}.Humidity`, 'value.humidity.forecast.0', '%');
        weather('daswetter.0.location_1.ForecastHourly.Hour_1');
        weather('daswetter.0.location_1.ForecastHourly.Current');
        // pirate-weather
        weather('pirate-weather.0.weather.currently');
        weather('pirate-weather.0.weather.hourly.00');
        weather('pirate-weather.0.weather.daily.01', '.forecast.1');
        weather('pirate-weather.0.weather.day_night.00');
        // accuweather, open-meteo-weather, openweathermap
        weather('accuweather.0.Current');
        weather('accuweather.0.Hourly.h0');
        weather('open-meteo-weather.0.Home.weather.forecast.day1');
        weather('openweathermap.0.forecast.current');
        weather('openweathermap.0.forecast.day0');
        // no weather
        value('0_userdata.0.heating.daily.temperature', 'value.temperature', '°C');
        value('0_userdata.0.pv.forecast.tomorrow', 'value.energy', 'kWh');

        const result = computeSelection(objects, config());
        assert.deepStrictEqual([...result.selected.keys()].sort(), [
            '0_userdata.0.heating.daily.temperature',
            '0_userdata.0.pv.forecast.tomorrow',
            'accuweather.0.Current.humidity',
            'accuweather.0.Current.temperature',
            'daswetter.0.location_1.ForecastHourly.Current.humidity',
            'daswetter.0.location_1.ForecastHourly.Current.temperature',
            'openweathermap.0.forecast.current.humidity',
            'openweathermap.0.forecast.current.temperature',
            'pirate-weather.0.weather.currently.humidity',
            'pirate-weather.0.weather.currently.temperature',
        ]);
        assert.ok(result.dropped['weather forecast'] >= 14, JSON.stringify(result.dropped));

        // on request they are recorded
        const wanted = computeSelection(objects, config({ includePatterns: ['*.ForecastDaily.*'] }));
        assert.ok(wanted.selected.has(`${day}.Temperature_Max`));
    });

    it('keeps motion off by default for privacy', () => {
        assert.ok(!computeSelection(createObjects(), config()).selected.has('zigbee.0.motion.occupancy'));
        const on = computeSelection(createObjects(), config({ categories: categoryModes({ catMotion: 'on' }) }));
        assert.strictEqual(on.selected.get('zigbee.0.motion.occupancy').category, 'motion');
    });

    it('treats a presence sensor like a motion sensor', () => {
        const objects = createObjects();
        objects['zigbee.0.motion.occupancy'].common.role = 'sensor.presence';
        assert.ok(!computeSelection(objects, config()).selected.has('zigbee.0.motion.occupancy'));
        const on = computeSelection(objects, config({ categories: categoryModes({ catMotion: 'on' }) }));
        const selected = on.selected.get('zigbee.0.motion.occupancy');
        assert.strictEqual(selected.category, 'motion');
        assert.strictEqual(selected.devType, 'presence');
    });

    it('switches categories off and records energy raw if wanted', () => {
        const result = computeSelection(
            createObjects(),
            config({ categories: categoryModes({ catLight: 'off', catEnergy: 'on' }) }),
        );
        assert.ok(!result.selected.has('zigbee.0.lamp.brightness'));
        assert.ok(!result.selected.has('0_userdata.0.kitchenLight'));
        assert.strictEqual(result.selected.get('zigbee.0.lamp.load_power').cls, DpClass.Continuous);
        assert.ok(result.dropped['category light off'] >= 2);
    });

    it('fills rooms and functions from the state, its channel or its device', () => {
        const { selected } = computeSelection(createObjects(), config());
        assert.strictEqual(selected.get('zigbee.0.lamp.brightness').room, 'Küche');
        assert.strictEqual(selected.get('zigbee.0.lamp.brightness').func, 'Light');
        assert.strictEqual(selected.get('zigbee.0.lamp.state').room, 'Küche');
        assert.strictEqual(selected.get('zigbee.0.lamp.state').func, null);
        assert.strictEqual(selected.get('zigbee.0.sensor.temperature').room, null);
    });

    it('lists a room only once if two enums have the same name', () => {
        const objects = createObjects();
        objects['enum.rooms.kueche'] = {
            _id: 'enum.rooms.kueche',
            type: 'enum',
            common: { name: 'Küche', members: ['zigbee.0.lamp', 'zigbee.0.lamp'] },
            native: {},
        };
        const { selected } = computeSelection(objects, config());
        assert.strictEqual(selected.get('zigbee.0.lamp.state').room, 'Küche');
    });

    it('puts the name of the channel or device in front of names like "SET"', () => {
        const objects = {};
        const add = (id, type, name) =>
            (objects[id] = { _id: id, type, common: name === undefined ? {} : { name }, native: {} });
        add('alias.0.Kueche', 'folder', 'Kueche');
        add('alias.0.Kueche.Licht', 'channel', 'Licht');
        add('alias.0.Kueche.Licht.SET', 'state', 'SET');
        add('alias.0.Kueche.Licht.ON_SET', 'state', 'Kueche Licht ON SET');
        add('shelly.0.plug1', 'device', { en: 'Washing machine', de: 'Waschmaschine' });
        add('shelly.0.plug1.Relay0', 'channel', 'Channel Relay0');
        add('shelly.0.plug1.Relay0.temperatureC', 'state', 'temperatureC');
        add('zigbee.0.lamp', 'device', 'Hallway lamp');
        add('zigbee.0.lamp.on_set', 'state', undefined);
        add('javascript.0.counter', 'state', 'counter');
        assert.strictEqual(displayName('alias.0.Kueche.Licht.SET', objects, 'de'), 'Licht SET');
        assert.strictEqual(displayName('alias.0.Kueche.Licht.ON_SET', objects, 'de'), 'Kueche Licht ON SET');
        assert.strictEqual(
            displayName('shelly.0.plug1.Relay0.temperatureC', objects, 'de'),
            'Waschmaschine temperatureC',
        );
        assert.strictEqual(displayName('zigbee.0.lamp.on_set', objects, 'en'), 'Hallway lamp on_set');
        assert.strictEqual(displayName('javascript.0.counter', objects, 'en'), 'counter');
    });

    it('requires a room or function if configured', () => {
        const { selected } = computeSelection(createObjects(), config({ requireEnum: true }));
        assert.ok(selected.has('zigbee.0.lamp.brightness'));
        assert.ok(!selected.has('zigbee.0.sensor.temperature'));
        assert.ok(!selected.has('0_userdata.0.kitchenLight'));
    });

    it('applies include and exclude rules after the automatic levels', () => {
        const { selected } = computeSelection(
            createObjects(),
            config({
                requireEnum: true,
                includePatterns: ['0_userdata.0.*'],
                excludePatterns: ['zigbee.0.lamp.load_power', '0_userdata.0.note'],
            }),
        );
        assert.ok(selected.has('0_userdata.0.counter'), 'include overrides requireEnum');
        assert.strictEqual(selected.get('0_userdata.0.counter').reason, 'Include rule');
        assert.strictEqual(selected.get('0_userdata.0.counter').category, null);
        assert.ok(!selected.has('0_userdata.0.note'), 'exclude wins over include');
        assert.ok(!selected.has('zigbee.0.lamp.load_power'));
    });

    it('lets the per-state setting override everything', () => {
        const objects = createObjects();
        objects['zigbee.0.sensor.battery'].common.custom = { 'recorder.0': { enabled: true, mode: 'always' } };
        objects['zigbee.0.sensor.temperature'].common.custom = { 'recorder.0': { enabled: true, mode: 'exclude' } };
        const { selected } = computeSelection(objects, config({ includePatterns: ['zigbee.0.sensor.*'] }));
        assert.strictEqual(selected.get('zigbee.0.sensor.battery').reason, 'Custom: always');
        assert.ok(!selected.has('zigbee.0.sensor.temperature'));
    });

    it('applies the per-state filter and the automatic mode', () => {
        const objects = createObjects();
        const custom = settings => ({ 'recorder.0': { enabled: true, ...settings } });
        objects['zigbee.0.sensor.temperature'].common.custom = custom({ mode: 'auto', filter: 'all' });
        objects['zigbee.0.lamp.brightness'].common.custom = custom({ mode: 'always', filter: 'aggregate' });
        objects['0_userdata.0.counter'].common.custom = custom({ mode: 'auto', filter: 'all' });
        const { selected } = computeSelection(objects, config());

        const temperature = selected.get('zigbee.0.sensor.temperature');
        assert.strictEqual(temperature.cls, DpClass.Discrete);
        assert.ok(temperature.reason.startsWith('Type detector'), 'mode "auto" keeps the reason');
        assert.ok(temperature.reason.includes('every change'));
        assert.strictEqual(selected.get('zigbee.0.lamp.brightness').cls, DpClass.Aggregated);
        assert.ok(!selected.has('0_userdata.0.counter'), 'mode "auto" does not select');
    });

    it('classifies by the measured rate', () => {
        const rates = new Map([
            ['zigbee.0.sensor.temperature', { perMin: 12, maxPerMin: 12, high: true, ts: 0 }],
            ['zigbee.0.lamp.state', { perMin: 100, maxPerMin: 100, high: true, ts: 0 }],
            ['0_userdata.0.kitchenLight', { perMin: 10, maxPerMin: 10, high: true, ts: 0 }],
        ]);
        const { selected } = computeSelection(createObjects(), config({ rates, extremeRate: 60 }));
        const temperature = selected.get('zigbee.0.sensor.temperature');
        assert.strictEqual(temperature.cls, DpClass.Aggregated);
        assert.ok(temperature.reason.includes('12/min'), temperature.reason);
        assert.strictEqual(selected.get('zigbee.0.lamp.state').cls, DpClass.Discarded, 'a boolean at 100/min');
        assert.strictEqual(selected.get('0_userdata.0.kitchenLight').cls, DpClass.Discrete, 'below the extreme rate');
    });

    it('updates the detection incrementally with the same result as a full run', async () => {
        const objects = createObjects();
        const detection = new DeviceDetection('recorder.0');
        const keysOf = () => Object.keys(objects).sort();
        const first = await detection.update(objects, keysOf(), () => new Promise(r => setImmediate(r)));
        assert.ok(first.has('zigbee.0.lamp.brightness'));

        // a new sensor, a deleted lamp, a changed role
        objects['zigbee.0.new'] = { _id: 'zigbee.0.new', type: 'device', common: { name: 'new' }, native: {} };
        objects['zigbee.0.new.temperature'] = {
            _id: 'zigbee.0.new.temperature',
            type: 'state',
            common: { name: 't', role: 'value.temperature', type: 'number', read: true, write: false },
            native: {},
        };
        for (const id of ['zigbee.0.lamp', 'zigbee.0.lamp.state', 'zigbee.0.lamp.brightness']) {
            delete objects[id];
            detection.invalidate(id);
        }
        detection.invalidate('zigbee.0.new');
        detection.invalidate('zigbee.0.new.temperature');

        const incremental = detection.updateSync(objects, keysOf());
        const full = new DeviceDetection('recorder.0').updateSync(objects, keysOf());
        assert.deepStrictEqual([...incremental.entries()].sort(), [...full.entries()].sort());
        assert.ok(incremental.has('zigbee.0.new.temperature'));
        assert.ok(!incremental.has('zigbee.0.lamp.brightness'));
    });

    it('classifies roles', () => {
        assert.ok(isNegativeRole('button.stop'));
        assert.ok(isNegativeRole('indicator.reachable'));
        assert.ok(isNegativeRole('info.status'));
        assert.ok(!isNegativeRole('indicator.lowbat'));
        assert.strictEqual(categoryOfRole('value.temperature').key, 'climate');
        assert.strictEqual(categoryOfRole('value.power.consumption').key, 'energy');
        assert.strictEqual(categoryOfRole('value.temperatureX'), undefined);
    });
});
