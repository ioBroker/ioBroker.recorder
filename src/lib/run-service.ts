/*
 * The runs of all devices: one tracker per device, fed first from the recording and then with the
 * live values. The recording closes every hole: the past before the first start, the time while
 * the runs were switched off, and the minutes since the last stored state after a crash.
 */
import { AGG_INTERVAL } from './aggregator';
import { firstEnd, type ImportedDevice, type ImportedRun } from './powerprint';
import type { RunDevice, RunDp } from './run-devices';
import { queryRuns, type OpenRunRow } from './run-query';
import type { RecordedValue } from './redundancy';
import { isSameTime, type DeviceInfo, type RunStore, type StoredDevice, type StoredRun } from './run-store';
import { RunTracker, type TrackedRun, type TrackerState } from './run-tracker';
import type { RunDevicesAnswer, RunsAnswer, RunsRequest } from './run-types';
import type { Storage } from './storage';

const MINUTE = 60_000;
/** A keyframe is written every hour: a longer distance means the instance did not run */
const KEYFRAME_GAP = 70 * MINUTE;
/** A restart that takes less is ignored */
const RESTART_GAP = 15 * MINUTE;
/** The states of the trackers are stored at least this often, for a crash */
const SAVE_INTERVAL = 5 * MINUTE;

/** Without an import for so long, nobody knows whether an imported device still runs */
const IMPORT_VALID = 30 * MINUTE;

export interface RunHost {
    log: Pick<ioBroker.Logger, 'debug' | 'info' | 'warn' | 'error'>;
    storage: () => Storage | null;
    /** The latest value of a datapoint */
    value: (dp: number) => number | null;
    now: () => number;
    /** Gives the event loop a chance between two devices */
    pause: () => Promise<void>;
}

export interface PriceSettings {
    /** Fixed price per kWh, `null`: none or by a state */
    fixed: number | null;
    /** State with the price; `factor` 0.01 for cents */
    id: string;
    factor: number;
}

type Input = 'power' | 'active' | 'counter';

/** A tracked device */
interface Live {
    device: RunDevice;
    stored: StoredDevice;
    tracker: RunTracker;
    /** Fingerprint of the definition: a change creates the tracker anew */
    definition: string;
    /** Finished, not stored yet */
    finished: StoredRun[];
}

interface Gap {
    from: number;
    to: number;
}

/** One step of the recording, in the order of time */
interface Step {
    ts: number;
    /** At the same time: gaps first */
    order: number;
    input?: Input;
    val?: number;
    gap?: Gap;
}

interface PriceAt {
    ts: number;
    price: number;
}

/** A run for the other host of a redundant pair, or the tracker of a device that runs right now */
export interface ExportedRun extends RecordedValue {
    device: DeviceInfo;
    run?: TrackedRun;
    state?: TrackerState;
}

/** The runs of a device that another adapter detects */
export type ImportedInfo = ImportedDevice & Pick<DeviceInfo, 'room' | 'func'>;

function infoOf(device: RunDevice): DeviceInfo {
    return {
        key: device.key,
        name: device.name,
        room: device.room,
        func: device.func,
        category: device.category,
        kind: device.settings.kind,
        measured: !!(device.power || device.counter),
    };
}

/** The price at a time; `prices` are sorted */
function priceOf(prices: PriceAt[], ts: number): number | null {
    let low = 0;
    let high = prices.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (prices[mid].ts <= ts) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    return low ? prices[low - 1].price : null;
}

const INPUTS: Input[] = ['active', 'counter', 'power'];

export class RunService {
    private readonly live = new Map<string, Live>();
    /** Devices of other adapters; `ts` = time of the last import */
    private readonly imported = new Map<
        string,
        { stored: StoredDevice; running: ImportedDevice['running']; ts: number }
    >();
    /** By `dp.id`; a datapoint belongs to one device only */
    private readonly inputs = new Map<number, { live: Live; input: Input; factor: number }>();
    private wanted = new Map<string, RunDevice>();
    private syncing: Promise<void> | null = null;
    private syncAgain = false;
    private rebuildRequested = false;
    /** After `rebuild`: where the computation starts, by `StoredDevice.id` */
    private restartAt = new Map<number, number>();
    private closed = false;
    private lastSave = 0;
    private price: number | null;
    /** Recorded prices while the recording is replayed, in the order of time */
    private replayPrices: PriceAt[] | null = null;

    /**
     * @param host the adapter
     * @param store the open database of the runs
     * @param priceSettings fixed price or state with the price
     * @param startedAt when the instance started: before it was not running
     */
    public constructor(
        private readonly host: RunHost,
        private readonly store: RunStore,
        private readonly priceSettings: PriceSettings,
        private readonly startedAt: number,
    ) {
        this.price = priceSettings.fixed;
        if (priceSettings.fixed !== null) {
            const count = store.addPrice(priceSettings.fixed);
            if (count) {
                host.log.info(`Runs: the price was applied to ${count} runs without a cost`);
            }
        }
    }

    /** The runs of the past are being computed */
    public get busy(): boolean {
        return this.syncing !== null;
    }

    // ---------------------------------------------------------------- devices

    /**
     * Tracks exactly these devices. New ones are computed from the recording first, one after the other.
     *
     * @param devices the devices by key
     */
    public sync(devices: Map<string, RunDevice>): Promise<void> {
        this.wanted = devices;
        if (this.syncing) {
            this.syncAgain = true;
            return this.syncing;
        }
        this.syncing = this.runSync()
            .catch(e => this.host.log.error(`Runs: ${(e as Error).message}`))
            .finally(() => {
                this.syncing = null;
            });
        return this.syncing;
    }

    /** Computes all runs of the recorded period anew, e.g. with another threshold */
    public rebuild(): Promise<void> {
        this.rebuildRequested = true;
        return this.sync(this.wanted);
    }

    private async runSync(): Promise<void> {
        do {
            this.syncAgain = false;
            if (this.rebuildRequested) {
                this.rebuildRequested = false;
                this.reset();
            }
            await this.applyDevices();
        } while ((this.syncAgain || this.rebuildRequested) && !this.closed);
    }

    private reset(): void {
        const oldest = this.host.storage()?.oldestTs() ?? null;
        this.live.clear();
        this.inputs.clear();
        this.restartAt = oldest === null ? new Map() : this.store.reset(oldest);
    }

    private async applyDevices(): Promise<void> {
        const now = this.host.now();
        const wanted = this.wanted;
        for (const [key, live] of [...this.live]) {
            const device = wanted.get(key);
            if (!device) {
                live.tracker.stop(now);
                this.save([live]);
                this.remove(live);
            } else if (
                JSON.stringify([device.power, device.active, device.counter, device.settings]) !== live.definition
            ) {
                live.tracker.advance(now);
                this.save([live]);
                this.remove(live);
            } else {
                live.device = device;
                this.store.upsertDevice(infoOf(device));
            }
        }

        const added: { device: RunDevice; stored: StoredDevice; from: number | null }[] = [];
        const oldest = this.host.storage()?.oldestTs() ?? null;
        for (const [key, device] of wanted) {
            if (this.live.has(key)) {
                continue;
            }
            const stored = this.store.upsertDevice(infoOf(device));
            if (stored.producer && !device.forced) {
                continue;
            }
            const from = stored.state ? stored.state.ts : oldest;
            const restart = this.restartAt.get(stored.id);
            added.push({
                device,
                stored,
                from: from === null ? null : Math.max(from, oldest ?? 0, restart ?? 0),
            });
        }
        if (!added.length) {
            return;
        }
        const first = added.reduce((min, { from }) => Math.min(min, from ?? min), now);
        const gaps = this.findGaps(first, now);
        const prices = this.readPrices(first, now);
        const started = Date.now();
        let runs = 0;
        for (const { device, stored, from } of added) {
            runs += this.start(device, stored, from, gaps, prices);
            await this.host.pause();
            if (this.closed) {
                return;
            }
        }
        this.restartAt.clear();
        this.host.log.info(
            `Runs: ${this.live.size} devices (${added.length} added), ` +
                `${runs} runs computed from the recording in ${Date.now() - started} ms`,
        );
    }

    private remove(live: Live): void {
        this.live.delete(live.device.key);
        for (const [dp, input] of this.inputs) {
            if (input.live === live) {
                this.inputs.delete(dp);
            }
        }
    }

    /**
     * Starts the tracker of a device: the recording from the last known state on, then the present.
     * Synchronous, so no live value gets lost in between.
     */
    private start(
        device: RunDevice,
        stored: StoredDevice,
        from: number | null,
        gaps: Gap[],
        prices: PriceAt[] | null,
    ): number {
        const finished: StoredRun[] = [];
        const tracker = new RunTracker(
            device.settings,
            {
                price: ts => this.priceAt(ts),
                onRun: run => finished.push({ dev: stored.id, ...run }),
            },
            stored.state,
        );
        if (this.priceSettings.fixed !== null) {
            tracker.addPrice(this.priceSettings.fixed);
        }
        const live: Live = {
            device,
            stored,
            tracker,
            definition: JSON.stringify([device.power, device.active, device.counter, device.settings]),
            finished,
        };
        const storage = this.host.storage();
        const now = this.host.now();
        if (storage && from !== null) {
            tracker.approx = true;
            storage.openRange(from, now);
            this.replayPrices = prices;
            try {
                for (const step of this.readSteps(storage, live, from, now, gaps, prices)) {
                    if (step.gap) {
                        const after = this.keyframeValue(storage, device.active, step.gap.to);
                        tracker.gap(step.gap.from, step.gap.to, after === null ? null : after !== 0);
                    } else if (!step.input) {
                        tracker.advance(step.ts);
                    } else if (!this.feed(live, step.input, step.ts, step.val!)) {
                        this.store.markProducer(stored);
                        return 0;
                    }
                }
            } finally {
                tracker.approx = false;
                this.replayPrices = null;
            }
        }
        for (const input of INPUTS) {
            const dp = device[input];
            const val = dp ? this.host.value(dp.dp) : null;
            if (dp && val !== null && !this.feed(live, input, now, val * dp.factor)) {
                this.store.markProducer(stored);
                return 0;
            }
        }
        tracker.advance(now);

        this.live.set(device.key, live);
        for (const input of INPUTS) {
            const dp = device[input];
            if (dp) {
                this.inputs.set(dp.dp, { live, input, factor: dp.factor });
            }
        }
        const count = finished.length;
        this.save([live]);
        return count;
    }

    // ---------------------------------------------------------------- the recording

    /** The times in which the instance did not run */
    private findGaps(from: number, now: number): Gap[] {
        const storage = this.host.storage();
        if (!storage) {
            return [];
        }
        const times = storage.keyframeTimes(from - KEYFRAME_GAP, now + 1);
        const gaps: Gap[] = [];
        for (let i = 1; i < times.length; i++) {
            if (times[i] - times[i - 1] > KEYFRAME_GAP) {
                gaps.push({ from: times[i - 1], to: times[i] });
            }
        }
        // the last stop is known exactly, if the runs were tracked until then
        const alive = this.store.alive();
        if (
            alive !== null &&
            alive >= from - KEYFRAME_GAP &&
            this.startedAt - alive > RESTART_GAP &&
            !times.some(ts => ts > alive && ts < this.startedAt)
        ) {
            const restart = { from: alive, to: this.startedAt };
            return [...gaps.filter(gap => gap.to <= alive || gap.from >= restart.to), restart];
        }
        return gaps;
    }

    private readPrices(from: number, now: number): PriceAt[] | null {
        if (this.priceSettings.fixed !== null || !this.priceSettings.id) {
            return null;
        }
        const storage = this.host.storage();
        const dp = storage?.getDp(this.priceSettings.id);
        if (!storage || !dp) {
            // not recorded: the prices of the past are unknown
            return [];
        }
        const values: { ts: number; val: number | null }[] = [];
        const before = storage.readValueBefore(dp.id, from);
        if (before) {
            values.push({ ts: from, val: before.val });
        } else {
            const first = storage.readKeyframeFrom(dp.id, from, now);
            if (first) {
                values.push(first);
            }
        }
        values.push(...storage.readEvents(dp.id, from, now));
        values.push(...storage.readAggregates(dp.id, from, now).map(row => ({ ts: row.ts, val: row.avg })));
        return values
            .filter((v): v is { ts: number; val: number } => v.val !== null)
            .map(v => ({ ts: v.ts, price: v.val * this.priceSettings.factor }))
            .sort((a, b) => a.ts - b.ts);
    }

    private priceAt(ts: number): number | null {
        return this.replayPrices ? priceOf(this.replayPrices, ts) : this.price;
    }

    /** The value of a datapoint in the keyframe written at the start of the instance */
    private keyframeValue(storage: Storage, dp: RunDp | null, ts: number): number | null {
        return dp ? (storage.readKeyframeFrom(dp.dp, ts, ts + RESTART_GAP)?.val ?? null) : null;
    }

    /** What the recording knows about a device from `from` on, in the order of time */
    private readSteps(
        storage: Storage,
        live: Live,
        from: number,
        now: number,
        gaps: Gap[],
        prices: { ts: number }[] | null,
    ): Step[] {
        const steps: Step[] = [];
        for (const input of INPUTS) {
            const dp = live.device[input];
            if (!dp) {
                continue;
            }
            const add = (ts: number, val: number | null): void => {
                if (val !== null) {
                    steps.push({ ts: Math.min(ts, now), order: 1, input, val: val * dp.factor });
                }
            };
            if (!live.tracker.state.ts) {
                // the value at the start of the recording
                const before = storage.readValueBefore(dp.dp, from);
                if (before) {
                    add(from, before.val);
                } else {
                    const first = storage.readKeyframeFrom(dp.dp, from, now);
                    if (first) {
                        add(first.ts, first.val);
                    }
                }
            }
            for (const event of storage.readEvents(dp.dp, from, now + 1)) {
                add(event.ts, event.val);
            }
            const rows = storage.readAggregates(dp.dp, from, now + 1);
            rows.forEach((row, i) => {
                if (input === 'counter') {
                    add(row.ts + AGG_INTERVAL, row.last);
                    return;
                }
                add(row.ts, row.avg);
                if (rows[i + 1]?.ts !== row.ts + AGG_INTERVAL) {
                    // no values in the next interval: the last one holds
                    add(row.ts + AGG_INTERVAL, row.last);
                }
            });
            for (const gap of gaps) {
                if (gap.to > from) {
                    add(gap.to, this.keyframeValue(storage, { dp: dp.dp, factor: 1 }, gap.to));
                }
            }
        }
        for (const gap of gaps) {
            if (gap.to > from) {
                steps.push({ ts: gap.to, order: 0, gap });
            }
        }
        for (const price of prices ?? []) {
            if (price.ts > from) {
                steps.push({ ts: price.ts, order: 0 });
            }
        }
        return steps.sort((a, b) => a.ts - b.ts || a.order - b.order);
    }

    // ---------------------------------------------------------------- live

    /**
     * Gives a value to the tracker.
     *
     * @returns false if the device is a producer or a storage: its power gets negative
     */
    private feed(live: Live, input: Input, ts: number, val: number): boolean {
        const { tracker, device } = live;
        if (input === 'active') {
            tracker.onActive(ts, val !== 0);
        } else if (input === 'counter') {
            tracker.onCounter(ts, val);
        } else {
            if (device.settings.kind === 'power' && !device.forced && val < -device.settings.threshold) {
                return false;
            }
            tracker.onPower(ts, val);
        }
        return true;
    }

    /**
     * Every update of a recorded datapoint, also without a change.
     *
     * @param dp `dp.id`
     * @param ts time of the value
     * @param val the value; booleans as 0/1
     */
    public onValue(dp: number, ts: number, val: number | null): void {
        const target = this.inputs.get(dp);
        if (!target || val === null) {
            return;
        }
        const { live, input, factor } = target;
        if (!this.feed(live, input, Math.min(ts, this.host.now()), val * factor)) {
            this.host.log.info(
                `Runs: ${live.device.key} has a negative power and is no consumer. Name it in the table of the devices to track it anyway`,
            );
            this.remove(live);
            try {
                this.store.markProducer(live.stored);
            } catch (e) {
                this.host.log.error(`Runs: ${(e as Error).message}`);
            }
        }
    }

    /** A new value of the state with the price */
    public setPrice(price: number | null): void {
        if (this.priceSettings.fixed !== null) {
            return;
        }
        // until now the old price counts
        this.advance();
        this.price = price === null ? null : price * this.priceSettings.factor;
    }

    private advance(): void {
        const now = this.host.now();
        for (const live of this.live.values()) {
            live.tracker.advance(now);
        }
    }

    /** Every minute: ends pauses, splits runs at midnight, stores what is new */
    public tick(): void {
        this.advance();
        const due = this.host.now() - this.lastSave >= SAVE_INTERVAL;
        const changed = [...this.live.values()].filter(
            live => live.finished.length || (due && live.tracker.state.run !== null),
        );
        if (changed.length || due) {
            this.save(changed);
        }
    }

    /** Stores the finished runs together with the state of the tracker: a run is never lost or stored twice */
    private save(lives: Live[]): void {
        const now = this.host.now();
        this.store.save(
            lives.flatMap(live => live.finished),
            lives.map(live => [live.stored, live.tracker.state]),
            // while the past is computed, the other devices still need the time of the last stop
            this.syncing ? undefined : now,
        );
        for (const live of lives) {
            live.finished.length = 0;
        }
        this.lastSave = now;
    }

    /** On unload */
    public close(): void {
        if (this.closed) {
            return;
        }
        this.closed = true;
        try {
            this.advance();
            this.save([...this.live.values()]);
        } finally {
            this.store.close();
        }
    }

    // ---------------------------------------------------------------- other adapters

    /**
     * Takes over the devices of another instance. It may have corrected the past (a run belongs to
     * another device), so everything it still knows is replaced; older runs stay.
     *
     * @param source the instance, e.g. "powerprint.0"
     * @param since end of the oldest run the instance knows, `null`: it knows none
     * @param devices all its devices
     */
    public importDevices(source: string, since: number | null, devices: ImportedInfo[]): void {
        if (this.closed) {
            return;
        }
        const now = this.host.now();
        const wanted = new Map(devices.map(device => [device.key, device]));
        for (const key of [...this.imported.keys()]) {
            if (key.startsWith(`${source}.`) && !wanted.has(key)) {
                this.imported.delete(key);
            }
        }
        for (const device of devices) {
            const stored = this.store.upsertDevice({
                key: device.key,
                name: device.name,
                room: device.room,
                func: device.func,
                category: 'energy',
                kind: 'estimated',
                measured: true,
            });
            this.imported.set(device.key, { stored, running: device.running, ts: now });
        }
        if (since === null) {
            // just installed or reset: nothing is known about the past
            return;
        }
        for (const stored of this.store.listDevices()) {
            if (stored.kind === 'estimated' && stored.key.startsWith(`${source}.`)) {
                // a device that is gone was deleted or merged: its runs belong to another one now
                this.importRuns(stored, since, wanted.get(stored.key)?.runs ?? [], now);
            }
        }
    }

    private importRuns(stored: StoredDevice, since: number, imported: ImportedRun[], now: number): void {
        const from = Math.min(since, firstEnd(imported) ?? since);
        const known = this.store.readRunsEndedFrom(stored, from);
        const costs = new Map(known.map(run => [`${run.start}|${run.end}|${run.energy}`, run.cost]));
        let prices: PriceAt[] | null | undefined;
        const runs = imported.map((run): StoredRun => {
            let cost = costs.get(`${run.start}|${run.end}|${run.energy}`) ?? null;
            if (cost === null && run.energy !== null) {
                if (prices === undefined) {
                    prices = this.readPrices(imported[0].start, now);
                }
                // `null`: a fixed price; a price that is not recorded is known only for the present
                const price = prices?.length ? priceOf(prices, run.start) : null;
                const current = !prices || run.end > now - RESTART_GAP ? this.price : null;
                const perKwh = price ?? current;
                cost = perKwh === null ? null : (run.energy / 1000) * perKwh;
            }
            return { dev: stored.id, ...run, continued: false, cost, approx: false };
        });
        const same =
            runs.length === known.length &&
            runs.every((run, i) => {
                const old = known[i];
                return (
                    run.start === old.start &&
                    run.end === old.end &&
                    run.energy === old.energy &&
                    run.cost === old.cost &&
                    run.maxPower === old.maxPower
                );
            });
        if (!same) {
            this.store.replaceRuns(stored, from, runs);
        }
    }

    /** The import was switched off or the instance stopped: nothing of it is running */
    public forgetImported(source: string): void {
        for (const key of [...this.imported.keys()]) {
            if (key.startsWith(`${source}.`)) {
                this.imported.delete(key);
            }
        }
    }

    // ---------------------------------------------------------------- redundant pair

    /**
     * The runs for the other host of a redundant pair.
     *
     * @param start start of the time in which it was off
     * @param end its end
     * @param limit number of finished runs at most
     */
    public async exportRuns(start: number, end: number, limit: number): Promise<ExportedRun[]> {
        await this.syncing;
        if (this.closed) {
            return [];
        }
        this.advance();
        this.save([...this.live.values()]);
        const infos = new Map(
            this.store.listDevices().map(({ id, producer: _producer, state: _state, ...info }) => [id, info]),
        );
        const values: ExportedRun[] = [];
        const runs = this.store.readRunsBetween(start, end, limit);
        for (const { dev, ...run } of runs) {
            const device = infos.get(dev);
            if (device) {
                values.push({ ts: Math.min(run.end, end), device, run });
            }
        }
        if (runs.length < limit) {
            for (const { stored, tracker } of this.live.values()) {
                const { state } = tracker;
                if (state.run && state.run.start <= end) {
                    values.push({ ts: end, device: infos.get(stored.id)!, state: structuredClone(state) });
                }
            }
        }
        return values;
    }

    /**
     * Stores the runs of the other host.
     *
     * @param values the runs, see `exportRuns`
     */
    public async adoptRuns(values: ExportedRun[]): Promise<void> {
        // otherwise the ones that are being computed from an incomplete recording would come later
        await this.syncing;
        if (this.closed) {
            return;
        }
        this.save([...this.live.values()]);
        const runs: StoredRun[] = [];
        const states: [StoredDevice, TrackerState][] = [];
        for (const { device, run, state } of values) {
            const stored = this.store.getDevice(device.key) ?? this.store.upsertDevice(device);
            const live = this.live.get(device.key);
            const own = live?.tracker.state.run;
            if (run) {
                runs.push({ dev: stored.id, ...run });
            } else if (state?.run && !(own && !own.approx && isSameTime(own.start, state.run.start))) {
                states.push([stored, state]);
                live && this.remove(live);
            }
        }
        this.store.adoptRuns(runs, states);
        if (states.length) {
            // the trackers go on from the state of the other host
            await this.sync(this.wanted);
        }
    }

    // ---------------------------------------------------------------- answers

    private openRuns(): OpenRunRow[] {
        const rows: OpenRunRow[] = [];
        const now = this.host.now();
        for (const { stored, running, ts } of this.imported.values()) {
            if (running && running.start < now && now - ts < IMPORT_VALID) {
                const energy = (running.power * (now - running.start)) / 3_600_000;
                rows.push({
                    dev: stored.id,
                    start: running.start,
                    end: now,
                    continued: false,
                    energy,
                    cost: this.price === null ? null : (energy / 1000) * this.price,
                    maxPower: running.power,
                    approx: false,
                    open: true,
                });
            }
        }
        for (const live of this.live.values()) {
            const run = live.tracker.running;
            if (run) {
                rows.push({ dev: live.stored.id, ...run, open: true });
            }
        }
        return rows;
    }

    /**
     * `getRuns`
     *
     * @param request the message
     * @param currency symbol of the currency
     */
    public getRuns(request: RunsRequest | null | undefined, currency: string): RunsAnswer {
        this.advance();
        const changed = [...this.live.values()].filter(live => live.finished.length);
        if (changed.length) {
            this.save(changed);
        }
        return queryRuns(this.store, this.openRuns(), request, currency, this.host.now());
    }

    /**
     * `getRunDevices`
     *
     * @param currency symbol of the currency
     */
    public getDevices(currency: string): RunDevicesAnswer {
        const withRuns = this.store.devicesWithRuns();
        const running = new Set(this.openRuns().map(run => run.dev));
        return {
            devices: this.store
                .listDevices()
                .map(device => ({
                    device,
                    active: this.live.has(device.key) || this.imported.has(device.key),
                }))
                .filter(({ device, active }) => active || withRuns.has(device.id))
                .map(({ device, active }) => ({
                    device: device.key,
                    name: device.name,
                    room: device.room,
                    func: device.func,
                    category: device.category,
                    kind: device.kind,
                    measured: device.measured,
                    active,
                    running: running.has(device.id),
                }))
                .sort((a, b) => a.name.localeCompare(b.name) || a.device.localeCompare(b.device)),
            first: this.store.first(),
            busy: this.busy,
            price: this.price !== null,
            currency,
        };
    }
}
