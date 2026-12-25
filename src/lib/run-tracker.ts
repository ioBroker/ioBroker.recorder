/*
 * Detection of the runs of one device, pure: the values go in in the order of time, finished runs
 * come out. The recording of the past and the live values go through the same tracker, so a run that
 * is on while the instance starts simply continues.
 *
 * - kind `power`: the device runs while its power is at least the threshold. It ends when the power
 *   stays below for the pause (a washing machine that soaks is one run); the end is dated back to
 *   the moment the power fell.
 * - kind `switch`: the device runs while its state is on (light) or open (window).
 *
 * The energy comes from the counter of the device if it has one that fits, else from the power.
 */

const HOUR = 3_600_000;
/** Without any value for this time the power of a device is unknown (plug offline) */
export const STALE = 6 * HOUR;
/** A run is split at midnight if it has lasted at least this long (23 h: the day the clocks change) */
const SPLIT_AFTER = 23 * HOUR;

export interface RunSettings {
    kind: 'power' | 'switch';
    /** W: the device runs at this power or more */
    threshold: number;
    /** ms below the threshold until a run is over */
    pause: number;
    /** ms: shorter runs do not count */
    min: number;
    /** The counter counts in kWh: too coarse for a small run */
    coarseCounter: boolean;
}

/** What a run has used up to a moment */
interface Usage {
    ts: number;
    /** Wh, power × time; `null`: the power was never known */
    wh: number | null;
    /** Cost of `wh`; `null`: the price was unknown at least once */
    cost: number | null;
}

interface OpenRun extends Usage {
    start: number;
    continued: boolean;
    /** Wh by the counter */
    counter: number;
    max: number | null;
    /** The power fell below the threshold: the end, if it does not come back in time */
    below: Usage | null;
    /** At the last value of the power */
    sample: Usage;
    approx: boolean;
}

/** Everything a tracker knows; JSON, so that a restart continues */
export interface TrackerState {
    kind: RunSettings['kind'];
    /** Everything up to here is processed */
    ts: number;
    power: number | null;
    active: boolean | null;
    counter: number | null;
    run: OpenRun | null;
}

export interface TrackedRun {
    start: number;
    end: number;
    continued: boolean;
    /** Wh */
    energy: number | null;
    cost: number | null;
    maxPower: number | null;
    approx: boolean;
}

export interface TrackerHost {
    /** Price per kWh at a time, `null` if unknown */
    price: (ts: number) => number | null;
    onRun: (run: TrackedRun) => void;
}

/** The first local midnight at which a run is split */
export function splitTime(start: number): number {
    const midnight = new Date(start);
    midnight.setHours(24, 0, 0, 0);
    if (midnight.getTime() - start < SPLIT_AFTER) {
        midnight.setHours(24, 0, 0, 0);
    }
    return midnight.getTime();
}

/**
 * The energy of a run: the counter, if it agrees roughly with the power, else the power. The means of
 * the recording are not weighted by time (a boiler that heats in bursts got 27 % too much): for an
 * approximate run the counter may differ more.
 */
function energyOf(wh: number | null, counter: number, coarse: boolean, approx: boolean): number | null {
    if (counter <= 0) {
        return wh;
    }
    if (wh === null || wh <= 0) {
        return counter;
    }
    // a counter that is seldom updated has the energy of the time before in its step
    const tolerance = approx ? 4 : 2;
    const fits = counter >= wh / tolerance && counter <= wh * tolerance;
    return fits && !(coarse && counter < 100) ? counter : wh;
}

export class RunTracker {
    private s: TrackerState;
    /** While the recording is replayed: the runs are marked as approximate */
    public approx = false;

    public constructor(
        public settings: RunSettings,
        private readonly host: TrackerHost,
        state?: TrackerState | null,
    ) {
        // a run detected by the power cannot go on by the switch
        this.s =
            state?.kind === settings.kind
                ? state
                : { kind: settings.kind, ts: 0, power: null, active: null, counter: null, run: null };
    }

    public get state(): TrackerState {
        return this.s;
    }

    /** A price was set while the device runs: the energy up to now gets it as well */
    public addPrice(price: number): void {
        const run = this.s.run;
        for (const usage of run ? [run, run.sample, run.below] : []) {
            if (usage && usage.cost === null) {
                usage.cost = ((usage.wh ?? 0) / 1000) * price;
            }
        }
    }

    /**
     * The running run up to the last processed time, `null` if the device is off. A run in its pause
     * may be over already: it still counts as running, but its `end` is where the pause began.
     */
    public get running(): TrackedRun | null {
        const run = this.s.run;
        return run && this.longEnough(run, run.below?.ts ?? this.s.ts) ? this.result(run, run.below ?? run) : null;
    }

    public onPower(ts: number, watt: number): void {
        ts = this.advance(ts);
        this.s.power = watt;
        this.evaluate(ts);
        const run = this.s.run;
        if (run) {
            run.sample = { ts, wh: run.wh, cost: run.cost };
        }
    }

    public onActive(ts: number, active: boolean): void {
        ts = this.advance(ts);
        if (this.s.active && !active && this.s.power !== null && this.settings.kind === 'power') {
            // switched off: some plugs do not report the power 0 afterwards
            this.s.power = 0;
        }
        this.s.active = active;
        this.evaluate(ts);
    }

    /** A value of the energy counter, in Wh */
    public onCounter(ts: number, wh: number): void {
        this.advance(ts);
        const before = this.s.counter;
        if (this.s.run && before !== null && wh > before) {
            this.s.run.counter += wh - before;
        }
        this.s.counter = wh;
    }

    /**
     * Nothing is known between `from` and `to`: the instance was not running.
     *
     * @param from last moment before
     * @param to first moment after
     * @param activeAfter the state after it: a light that is still on stayed on
     */
    public gap(from: number, to: number, activeAfter: boolean | null): void {
        if (to <= this.s.ts) {
            return;
        }
        from = this.advance(from);
        const run = this.s.run;
        if (run && !(this.settings.kind === 'switch' && activeAfter)) {
            this.finish(run.below ?? this.usage(run, from));
        }
        this.s.power = null;
        this.s.counter = null;
        this.s.active = activeAfter;
        // the time of the gap counts for the duration, but nothing was measured in it
        this.s.ts = to;
        if (this.s.run) {
            this.s.run.ts = to;
        }
    }

    /** The device is not tracked anymore: a running run ends now */
    public stop(ts: number): void {
        ts = this.advance(ts);
        const run = this.s.run;
        if (run) {
            this.finish(run.below ?? this.usage(run, ts));
        }
    }

    /**
     * Time passes without a new value: energy of the running device, end of a pause, midnight.
     *
     * @param to the time; the clock may have been set back, then the last processed time counts
     * @returns the processed time
     */
    public advance(to: number): number {
        const s = this.s;
        if (to <= s.ts) {
            return s.ts;
        }
        while (s.run) {
            const run = s.run;
            const over = run.below ? run.below.ts + this.settings.pause : Infinity;
            const stale = this.settings.kind === 'power' && !s.active ? run.sample.ts + STALE : Infinity;
            // not within a pause: the run may turn out to have ended before midnight
            const split = run.below ? Infinity : Math.max(splitTime(run.start), s.ts);
            const next = Math.min(over, stale, split);
            if (next > to) {
                break;
            }
            this.accrue(Math.max(next, s.ts));
            if (next === over) {
                this.finish(run.below!);
            } else if (next === stale) {
                this.finish(run.sample);
                s.power = null;
            } else {
                this.finish(this.usage(run, s.ts));
                s.run = this.begin(s.ts, true);
            }
        }
        this.accrue(to);
        return to;
    }

    /** Energy and cost from the last processed time to `ts` with the last known power */
    private accrue(ts: number): void {
        const { run, power } = this.s;
        if (run) {
            if (power !== null) {
                const wh = (Math.max(0, power) * (ts - this.s.ts)) / HOUR;
                const price = this.host.price(this.s.ts);
                run.wh = (run.wh ?? 0) + wh;
                run.cost = run.cost === null || price === null ? null : run.cost + (wh / 1000) * price;
            }
            run.ts = ts;
        }
        this.s.ts = ts;
    }

    private usage(run: OpenRun, ts: number): Usage {
        return { ts, wh: run.wh, cost: run.cost };
    }

    private begin(ts: number, continued: boolean): OpenRun {
        const sample: Usage = { ts, wh: null, cost: 0 };
        return {
            ...sample,
            start: ts,
            continued,
            counter: 0,
            max: this.s.power,
            below: null,
            sample,
            approx: this.approx,
        };
    }

    /** Starts, pauses, continues or ends the run after a new value */
    private evaluate(ts: number): void {
        const s = this.s;
        const on = this.settings.kind === 'power' ? (s.power ?? 0) >= this.settings.threshold : !!s.active;
        if (on) {
            if (s.run) {
                s.run.below = null;
            } else {
                s.run = this.begin(ts, false);
            }
        } else if (s.run && !s.run.below) {
            const end = this.usage(s.run, ts);
            if (this.settings.kind === 'switch' || !this.settings.pause) {
                this.finish(end);
            } else {
                s.run.below = end;
            }
        }
        if (s.run && s.power !== null && (s.run.max === null || s.power > s.run.max)) {
            s.run.max = s.power;
        }
    }

    private longEnough(run: OpenRun, end: number): boolean {
        return run.continued || (end > run.start && end - run.start >= this.settings.min);
    }

    private result(run: OpenRun, end: Usage): TrackedRun {
        const energy = energyOf(end.wh, run.counter, this.settings.coarseCounter, run.approx);
        let cost: number | null = null;
        if (energy !== null) {
            if (end.wh !== null && end.wh > 0) {
                // the prices of the run, applied to the energy of the counter
                cost = end.cost === null ? null : (end.cost * energy) / end.wh;
            } else {
                const price = this.host.price(run.start);
                cost = price === null ? null : (energy / 1000) * price;
            }
        }
        return {
            start: run.start,
            end: end.ts,
            continued: run.continued,
            energy,
            cost,
            maxPower: run.max,
            approx: run.approx,
        };
    }

    private finish(end: Usage): void {
        const run = this.s.run;
        this.s.run = null;
        if (run && end.ts > run.start && this.longEnough(run, end.ts)) {
            this.host.onRun(this.result(run, end));
        }
    }
}
