/*
 * The recording of this host for the instance on the other host of a redundant pair, and the other way round. The IDs of
 * datapoints and sources are different in the files of both hosts, so everything is sent with the object ID.
 */
import { AGG_INTERVAL, type AggregateRow } from './aggregator';
import { dayKey, dayStart, type StatDayRow } from './days';
import type { AnomalyDetector } from './detector';
import type { RecordedChange, RecordedSeries, RecordedValue, RecordStore } from './redundancy';
import type { ExportedRun, RunService } from './run-service';
import { classifySource } from './source';
import type { StatHourRow } from './stats';
import type { Storage } from './storage';
import type { AnomalyRecord, DpDefinition, DpInfo, KeyframeRow, RateInfo, RecordedEvent } from './types';

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** ID of the 5 minute values of a datapoint, followed by its object ID */
const AGGREGATES = 'aggregates:';
/** Both hosts write a keyframe every full hour, one of them is enough */
const SAME_KEYFRAME = 5 * MINUTE;
/** Both hosts detect the same anomaly, but not in the same second */
const SAME_ANOMALY = 10 * MINUTE;

/** A datapoint, also one that is not recorded anymore */
type DatapointValue = RecordedValue & DpDefinition & Pick<DpInfo, 'firstSeen' | 'lastSeen'> & { rate?: RateInfo };
type EventValue = RecordedValue & {
    oid: string;
    val?: number;
    sval?: string;
    ack?: 1;
    from?: string;
    user?: string;
    c?: string;
};
type AggregateValue = RecordedValue & Pick<AggregateRow, 'min' | 'max' | 'avg' | 'last'>;
type KeyframeValue = RecordedValue & { oid: string; val?: number; sval?: string };
type StatValue = RecordedValue & { oid: string; bf: boolean } & Omit<StatHourRow, 'ts' | 'dp'>;
type DayValue = RecordedValue & { oid: string } & Omit<StatDayRow, 'dp'>;
type AnomalyValue = RecordedValue & { oid: string } & Omit<AnomalyRecord, 'id' | 'dp'>;

export interface RecordStoreHost {
    /** The open files; `null` while the instance starts or ends */
    storage: () => Storage | null;
    runs: () => RunService | null;
    anomalies: () => AnomalyDetector | null;
    /** Writes everything that is only in the memory */
    flush: () => void;
    /** Time of the oldest value that is not written yet, `null` if there is none */
    oldestPending: () => number | null;
    /** The files were created at this start */
    isNew: () => boolean;
    /** Something of the other host was stored */
    onStored: (what: 'rates' | 'events' | 'statistics') => void;
    applyChange: (change: RecordedChange) => Promise<void>;
    now: () => number;
}

/** `null` is the usual case and does not need to be sent */
const orUndefined = <T>(value: T | null): T | undefined => value ?? undefined;

export class RecorderStore implements RecordStore {
    public constructor(private readonly host: RecordStoreHost) {}

    private get storage(): Storage {
        const storage = this.host.storage();
        if (!storage) {
            throw new Error('The recording is not open');
        }
        return storage;
    }

    public getSeries = (): Promise<RecordedSeries[]> => {
        const { storage } = this;
        const aggregated = storage.aggregatedDps().map(dp => `${AGGREGATES}${dp.oid}`);
        // the datapoints are needed by the others
        const ids = ['datapoints', 'events', ...aggregated, 'keyframes', 'statistics', 'days', 'anomalies', 'runs'];
        return Promise.resolve(ids.map(id => ({ id })));
    };

    /**
     * @param id ID of the series
     * @param start time of the first value
     * @param end time of the last value
     * @param limit number of values. There can be more of them, as all values with the last time are included
     */
    public read = async (id: string, start: number, end: number, limit: number): Promise<RecordedValue[]> => {
        const { storage } = this;
        if (id.startsWith(AGGREGATES)) {
            const dp = storage.getDp(id.substring(AGGREGATES.length));
            // an interval belongs to the time at which it is over
            const [from, to] = [start - AGG_INTERVAL, end - AGG_INTERVAL];
            const rows = dp ? storage.readAggregates(dp.id, from, to + 1, limit) : [];
            return rows.map(({ ts, min, max, avg, last }): AggregateValue => ({
                ts: ts + AGG_INTERVAL,
                min,
                max,
                avg,
                last,
            }));
        }
        const oidOf = (dp: number): string => storage.getDpById(dp)?.oid ?? '';
        switch (id) {
            case 'datapoints':
                return this.readDatapoints(end);

            case 'events': {
                this.flushUntil(end);
                const values: EventValue[] = [];
                for (const { ts, dp, val, sval, ack, src } of storage.readEventsFrom(start, end, limit)) {
                    const source = src === null ? undefined : storage.getSource(src);
                    values.push({
                        ts,
                        oid: oidOf(dp),
                        val: orUndefined(val),
                        sval: orUndefined(sval),
                        ack: ack ? 1 : undefined,
                        from: orUndefined(source?.from ?? null),
                        user: orUndefined(source?.user ?? null),
                        c: orUndefined(source?.comment ?? null),
                    });
                }
                return values;
            }

            case 'keyframes':
                return storage.readKeyframeRowsFrom(start, end, limit).map(({ ts, dp, val, sval }): KeyframeValue => ({
                    ts,
                    oid: oidOf(dp),
                    val: orUndefined(val),
                    sval: orUndefined(sval),
                }));

            case 'statistics':
                return storage
                    .readStatHoursFrom(start - HOUR, end - HOUR, limit)
                    .map(({ ts, dp, ...row }): StatValue => ({ ...row, ts: ts + HOUR, oid: oidOf(dp) }));

            case 'days':
                // a day belongs to the time at which it is over
                return storage
                    .readStatDaysFrom(dayKey(start - 1), dayKey(dayStart(dayKey(end)) - 1), limit)
                    .map(({ dp, ...row }): DayValue => ({ ...row, ts: dayStart(row.day, 1), oid: oidOf(dp) }));

            case 'anomalies':
                return storage
                    .readAnomalies(start, end + 1, 'all', -1)
                    .reverse()
                    .map(({ id: _id, dp, ...anomaly }): AnomalyValue => ({ ...anomaly, oid: oidOf(dp) }));

            case 'runs':
                return (await this.host.runs()?.exportRuns(start, end, limit)) ?? [];

            default:
                return [];
        }
    };

    /** Nothing of the time until `ts` is only in the memory afterwards */
    private flushUntil(ts: number): void {
        const oldest = this.host.oldestPending();
        if (oldest !== null && oldest <= ts) {
            this.host.flush();
        }
    }

    private readDatapoints(end: number): DatapointValue[] {
        const { storage } = this;
        const rates = storage.loadRates();
        return storage.listDps().map(({ id, active: _active, ...dp }) => ({ ...dp, ts: end, rate: rates.get(id) }));
    }

    public write = async ({ id }: RecordedSeries, values: RecordedValue[]): Promise<void> => {
        const { storage } = this;
        if (id.startsWith(AGGREGATES)) {
            const dp = storage.getDp(id.substring(AGGREGATES.length));
            if (dp) {
                // this host only knows a part of an interval in which it was started
                const rows = (values as AggregateValue[]).map(({ ts, min, max, avg, last }) => ({
                    ts: ts - AGG_INTERVAL,
                    dp: dp.id,
                    min,
                    max,
                    avg,
                    last,
                }));
                storage.write([], undefined, rows);
            }
            return;
        }
        switch (id) {
            case 'datapoints':
                return this.writeDatapoints(values as DatapointValue[]);
            case 'events':
                return this.writeEvents(values as EventValue[]);
            case 'keyframes':
                return this.writeKeyframes(values as KeyframeValue[]);
            case 'statistics':
                return this.writeStatistics(values as StatValue[]);
            case 'days':
                return this.writeDays(values as DayValue[]);
            case 'anomalies':
                return this.writeAnomalies(values as AnomalyValue[]);
            case 'runs':
                this.host.flush();
                await this.host.runs()?.adoptRuns(values as ExportedRun[]);
        }
    };

    private writeDatapoints(values: DatapointValue[]): void {
        const { storage } = this;
        const known = storage.loadRates();
        const rates = new Map<number, RateInfo>();
        storage.batchMeta(() => {
            for (const { ts: _ts, rate, firstSeen, lastSeen, ...definition } of values) {
                const dp = storage.adoptDp(definition, firstSeen, lastSeen);
                if (rate && !known.has(dp.id)) {
                    rates.set(dp.id, rate);
                }
            }
        });
        if (rates.size) {
            storage.saveRates(rates);
            this.host.onStored('rates');
        }
    }

    private writeEvents(values: EventValue[]): void {
        const { storage } = this;
        this.flushUntil(values.at(-1)!.ts);
        const keyOf = ({ ts, dp, val, sval, ack }: Omit<RecordedEvent, 'src'>): string =>
            `${ts} ${dp} ${ack ? 1 : 0} ${val} ${sval}`;
        const own = storage.readAllEvents(values[0].ts, values.at(-1)!.ts + 1);
        const known = new Set(own.map(keyOf));
        const events: RecordedEvent[] = [];
        for (const { ts, oid, val, sval, ack, from, user, c } of values) {
            const dp = storage.getDp(oid)?.id;
            if (dp === undefined) {
                continue;
            }
            const event = { ts, dp, val: val ?? null, sval: sval ?? null, ack: !!ack };
            if (!known.has(keyOf(event))) {
                events.push({ ...event, src: storage.getSourceId(from, user, classifySource(from), c) });
            }
        }
        if (events.length) {
            storage.write(events);
            this.host.onStored('events');
        }
    }

    private writeKeyframes(values: KeyframeValue[]): void {
        const { storage } = this;
        const byTime = new Map<number, KeyframeRow[]>();
        for (const { ts, oid, val, sval } of values) {
            const dp = storage.getDp(oid)?.id;
            const rows = byTime.get(ts) ?? [];
            byTime.set(ts, rows);
            if (dp !== undefined) {
                rows.push({ dp, val: val ?? null, sval: sval ?? null });
            }
        }
        for (const [ts, rows] of byTime) {
            const own = storage.keyframeTimes(ts - SAME_KEYFRAME, ts + SAME_KEYFRAME);
            // the rows of the same one can come in two parts
            if (own.every(time => time === ts)) {
                storage.write([], { ts, rows });
            }
        }
    }

    private writeStatistics(values: StatValue[]): void {
        const { storage } = this;
        for (const isBackfill of [false, true]) {
            const rows = values
                .filter(({ bf }) => bf === isBackfill)
                .flatMap(({ ts, oid, bf: _bf, ...row }): StatHourRow[] => {
                    const dp = storage.getDp(oid)?.id;
                    return dp === undefined ? [] : [{ ...row, ts: ts - HOUR, dp }];
                });
            storage.writeStatHours(rows, isBackfill);
        }
        this.host.onStored('statistics');
    }

    private writeDays(values: DayValue[]): void {
        const { storage } = this;
        storage.writeStatDays(
            values.flatMap(({ ts: _ts, oid, ...row }): StatDayRow[] => {
                const dp = storage.getDp(oid)?.id;
                return dp === undefined ? [] : [{ ...row, dp }];
            }),
        );
    }

    private writeAnomalies(values: AnomalyValue[]): void {
        const { storage } = this;
        const own = storage.readAnomalies(values[0].ts - SAME_ANOMALY, values.at(-1)!.ts + SAME_ANOMALY, 'all', -1);
        for (const { oid, ...anomaly } of values) {
            const dp = storage.getDp(oid)?.id;
            const isKnown = own.some(
                other =>
                    other.dp === dp && other.rule === anomaly.rule && Math.abs(other.ts - anomaly.ts) < SAME_ANOMALY,
            );
            if (dp !== undefined && !isKnown) {
                this.host.anomalies()?.adopt({ ...anomaly, dp });
            }
        }
    }

    public getStoredUntil = (): number => {
        const oldest = this.host.oldestPending();
        return oldest === null ? this.host.now() : oldest - 1;
    };

    /** The statistics of the running hour start anew with the instance, and are written some seconds after its end */
    public getCompleteFrom = (): number => (Math.floor(this.host.now() / HOUR) + 1) * HOUR + MINUTE;

    public isNew = (): boolean => this.host.isNew();

    public applyChange = (change: RecordedChange): Promise<void> => this.host.applyChange(change);
}
