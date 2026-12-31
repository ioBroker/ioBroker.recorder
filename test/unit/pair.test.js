'use strict';

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { existsSync, mkdtempSync, rmSync } = require('node:fs');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// The instance in a redundant pair of js-controller. adapter-core is replaced, js-controller is not needed.

const LAMP = 'hue.0.lamp.on';
const TRIGGER = '0_userdata.0.away';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

let dir;

/** An instance; on the slave of a pair js-controller ignores everything it writes */
class FakeAdapter extends EventEmitter {
    constructor() {
        super();
        this.namespace = 'recorder.0';
        this.FORBIDDEN_CHARS = /[^._\-/ :!#$%&()+=@^{}|~\p{Ll}\p{Lu}\p{Nd}]+/gu;
        this.logs = [];
        const push = level => message => this.logs.push(`${level}: ${message}`);
        this.log = { silly() {}, debug() {}, info: push('info'), warn: push('warn'), error: push('error') };
        this.written = {};
        this.notifications = [];
        this.sent = [];
        this.subscribed = new Set();
        for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']) {
            this[name] = globalThis[name];
        }
    }
    async getForeignObjectAsync(id) {
        return id === 'system.config' ? { common: { language: 'en' } } : null;
    }
    async getForeignObjectsAsync(_pattern, type) {
        return Object.fromEntries(Object.entries(this.objects).filter(([, obj]) => obj.type === type));
    }
    async getObjectViewAsync() {
        return { rows: [] };
    }
    async getObjectAsync() {
        return null;
    }
    async setObjectNotExistsAsync() {}
    async setObjectAsync(id) {
        this.written[id] = 'object';
    }
    async getForeignStatesAsync(ids) {
        return Object.fromEntries(ids.map(id => [id, this.states[id]]));
    }
    async getForeignStateAsync(id) {
        return this.states[id];
    }
    async getStateAsync(id) {
        return this.states[`${this.namespace}.${id}`];
    }
    async setStateAsync(id, val) {
        this.written[id] = val;
    }
    async setStateChangedAsync(id, val) {
        this.written[id] = val;
    }
    async setForeignStateAsync(id, state) {
        this.written[id] = state.val;
    }
    async subscribeForeignObjectsAsync() {}
    async subscribeForeignStatesAsync(ids) {
        [ids].flat().forEach(id => this.subscribed.add(id));
    }
    async subscribeStatesAsync(id) {
        this.subscribed.add(`${this.namespace}.${id}`);
    }
    async unsubscribeForeignStatesAsync() {}
    async registerNotification(_scope, _category, text) {
        this.notifications.push(text);
    }
    sendTo(_to, _command, message, callback) {
        this.sent.push(message);
        typeof callback === 'function' && callback(message);
    }
}

function loadAdapter() {
    const mainPath = require.resolve('../../build/main.js');
    const originalLoad = Module._load;
    delete require.cache[mainPath];
    Module._load = function (request, ...rest) {
        return request === '@iobroker/adapter-core'
            ? { Adapter: FakeAdapter, getAbsoluteInstanceDataDir: () => join(dir, 'recorder.0') }
            : originalLoad.call(this, request, ...rest);
    };
    try {
        return require(mainPath);
    } finally {
        Module._load = originalLoad;
        delete require.cache[mainPath];
    }
}

describe('redundant pair: instance', () => {
    let create;
    let adapter;
    let becomeMaster;

    before(() => {
        create = loadAdapter();
    });

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'recorder-instance-'));
        adapter = null;
    });

    afterEach(async () => {
        await stop();
        rmSync(dir, { recursive: true, force: true });
    });

    async function stop() {
        const current = adapter;
        adapter = null;
        await new Promise(resolve => (current ? current.emit('unload', resolve) : resolve()));
    }

    const state = (val, more = {}) => {
        const ts = Date.now();
        return { val, ts, lc: ts, ack: true, from: 'system.adapter.hue.0', q: 0, ...more };
    };

    /**
     * @param role role of the host, none with an older js-controller
     * @param options what is different
     * @param options.config settings of the instance
     * @param options.states current states
     */
    async function start(role, { config = {}, states = {} } = {}) {
        adapter = create({});
        adapter.config = {
            catLight: 'on',
            mirrorStates: true,
            simulation: true,
            simTrigger: TRIGGER,
            runs: true,
            runPowerprint: true,
            anoInstance: 'telegram.0',
            ...config,
        };
        const common = { type: 'boolean', role: 'switch.light', read: true, write: true };
        adapter.objects = {
            'hue.0.lamp': { _id: 'hue.0.lamp', type: 'channel', common: { name: 'Lamp' }, native: {} },
            [LAMP]: { _id: LAMP, type: 'state', common: { name: 'On', ...common }, native: {} },
            'enum.rooms.bath': {
                _id: 'enum.rooms.bath',
                type: 'enum',
                common: { name: 'Bath', members: ['hue.0.lamp'] },
            },
        };
        adapter.states = { [LAMP]: state(false), [TRIGGER]: state(false), ...states };
        adapter.steps = [];
        const waiting = new Promise(resolve => (becomeMaster = resolve));
        if (role) {
            adapter.redundancy = {
                role,
                ownAddress: role === 'single' ? null : '192.168.1.12',
                receiveCommands: () => adapter.steps.push('receiveCommands'),
                whenActive: async () => {
                    adapter.steps.push('whenActive');
                    await waiting;
                    adapter.redundancy.role = 'master';
                },
                syncRecords: store => {
                    adapter.steps.push('syncRecords');
                    adapter.store = store;
                },
                changeRecords: change => adapter.steps.push(change),
            };
        }
        adapter.emit('ready');
        await delay(150);
        assert.deepStrictEqual(
            adapter.logs.filter(line => /^(warn|error)/.test(line)),
            [],
        );
    }

    const events = async () => {
        const values = await adapter.store.read('events', 0, Date.now(), 100);
        return values.map(({ oid, val, from }) => [oid, val, from]);
    };

    it('works without a pair as before', async () => {
        for (const role of [undefined, 'single']) {
            await start(role);
            assert.ok(!adapter.steps.includes('receiveCommands'));
            assert.ok(!adapter.steps.includes('whenActive'));
            assert.ok(!adapter.store);
            assert.ok(!existsSync(join(dir, 'recorder.0', 'host.json')));
            assert.strictEqual(adapter.written['simulation.enabled'], false);
            assert.strictEqual(adapter.written['replay.active'], false);
            assert.ok(Object.keys(adapter.written).some(id => id.startsWith('mirror.')));
            await stop();
        }
    });

    it('the slave records too', async () => {
        await start('slave');
        assert.deepStrictEqual(adapter.steps, ['receiveCommands', 'syncRecords', 'whenActive']);
        assert.strictEqual(adapter.store.isNew(), true);
        assert.deepStrictEqual(adapter.written, {}, 'js-controller would ignore it');
        adapter.emit(
            'stateChange',
            LAMP,
            state(true, { ack: false, from: 'system.adapter.web.0', user: 'system.user.a' }),
        );
        adapter.emit('stateChange', LAMP, state(true));
        assert.deepStrictEqual(await events(), [
            [LAMP, 1, 'system.adapter.web.0'],
            [LAMP, 1, 'system.adapter.hue.0'],
        ]);
        await stop();
        // the files stay
        await start('slave');
        assert.strictEqual(adapter.store.isNew(), false);
        assert.strictEqual((await events()).length, 2);
    });

    it('only the master simulates presence, replays and notifies', async () => {
        await start('slave', { states: { 'recorder.0.simulation.enabled': state(true) } });
        const command = id => adapter.emit('stateChange', `recorder.0.${id}`, state(true, { ack: false }));
        command('simulation.enabled');
        command('replay.active');
        adapter.emit('stateChange', TRIGGER, state(true));
        await adapter.notifyAnomaly('text');
        await delay(50);
        const isIgnored = id => !(id in adapter.written);
        assert.ok(isIgnored('simulation.enabled') && isIgnored('replay.active'));
        assert.ok(!Object.keys(adapter.written).some(id => id.startsWith('mirror.')));
        assert.deepStrictEqual([adapter.notifications, adapter.sent], [[], []]);

        adapter.written = {};
        becomeMaster();
        await delay(100);
        assert.strictEqual(adapter.written['simulation.enabled'], true, 'nobody is at home');
        assert.strictEqual(adapter.written['replay.active'], false);
        assert.strictEqual(adapter.written['info.recordedCount'], 1);
        assert.ok('anomaly.count' in adapter.written && 'info.dbSize' in adapter.written);
        assert.ok(Object.keys(adapter.written).some(id => id.startsWith('mirror.')));
        await adapter.notifyAnomaly('text');
        assert.deepStrictEqual(adapter.notifications, ['text']);
        assert.strictEqual(adapter.sent.length, 1);
    });

    it('can end while it waits', async () => {
        await start('slave');
        const current = adapter;
        await stop();
        current.written = {};
        becomeMaster();
        await delay(50);
        assert.deepStrictEqual(current.written, {});
        assert.deepStrictEqual(
            current.logs.filter(line => /^(warn|error)/.test(line)),
            [],
        );
    });

    it('tells the other host what a message changes', async () => {
        await start('master');
        const send = (command, message) => adapter.emit('message', { command, message, from: 'x', callback: 1 });
        send('rebuildRuns');
        send('ackAnomaly', {});
        send('ackAnomaly', { id: 99 });
        const anomaly = { rule: 'long', ts: Date.now(), endTs: null, ackTs: null, val: 1, text: 'x' };
        await adapter.store.write({ id: 'anomalies' }, [{ ...anomaly, oid: LAMP }]);
        send('ackAnomaly', { id: 1 });
        assert.deepStrictEqual(adapter.steps.slice(1), [
            { type: 'rebuildRuns' },
            { type: 'ack' },
            { type: 'ack', oid: LAMP, rule: 'long' },
        ]);
        await adapter.store.write({ id: 'anomalies' }, [{ ...anomaly, ts: Date.now() - 86_400_000, oid: LAMP }]);
        await adapter.store.applyChange({ type: 'ack', oid: LAMP, rule: 'long' });
        assert.strictEqual(adapter.written['anomaly.count'], 0);
    });
});
