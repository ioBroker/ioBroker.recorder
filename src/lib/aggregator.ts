import { circularRange, normalize, shortDelta, type Circle } from './circular';

export const AGG_INTERVAL = 300_000; // 5 minutes

/** One row of the table `agg5` */
export interface AggregateRow {
    /** Start of the 5 minute interval */
    ts: number;
    dp: number;
    min: number;
    max: number;
    avg: number;
    last: number;
}

interface Bucket {
    ts: number;
    /** Of the unwrapped values for a direction, see `setCircle` */
    min: number;
    max: number;
    sum: number;
    count: number;
    last: number;
    /** The last value unwrapped (only for a direction) */
    unwrapped: number;
}

/**
 * Collects the values of high-frequency datapoints into 5 minute intervals (min, max, mean of the
 * samples, last value). An interval is emitted when a value of a later interval arrives or when
 * the interval is over at the time of a write.
 */
export class Aggregator {
    private readonly buckets = new Map<number, Bucket>();
    private readonly circles = new Map<number, Circle>();
    private closed: AggregateRow[] = [];

    /**
     * Marks a datapoint as a direction or longitude: its mean, minimum and maximum are computed the short way round
     * (350° and 10° give 0°). The maximum of an interval may then be smaller than its minimum (350 ... 10).
     *
     * @param dp `dp.id`
     * @param circle its circle, `null` for an ordinary number
     */
    public setCircle(dp: number, circle: Circle | null): void {
        if (circle) {
            this.circles.set(dp, circle);
        } else {
            this.circles.delete(dp);
        }
    }

    public add(dp: number, ts: number, value: number): void {
        const start = Math.floor(ts / AGG_INTERVAL) * AGG_INTERVAL;
        let bucket = this.buckets.get(dp);
        if (bucket && bucket.ts !== start) {
            if (start < bucket.ts) {
                // a late value of an interval that is already closed: ignore it
                return;
            }
            this.closed.push(this.toRow(dp, bucket));
            bucket = undefined;
        }
        if (!bucket) {
            this.buckets.set(dp, {
                ts: start,
                min: value,
                max: value,
                sum: value,
                count: 1,
                last: value,
                unwrapped: value,
            });
            return;
        }
        const circle = this.circles.get(dp);
        // a direction: every step the short way round, 350 → 10 is 350 → 370
        const unwrapped = circle ? bucket.unwrapped + shortDelta(bucket.last, value, circle) : value;
        if (unwrapped < bucket.min) {
            bucket.min = unwrapped;
        }
        if (unwrapped > bucket.max) {
            bucket.max = unwrapped;
        }
        bucket.sum += unwrapped;
        bucket.count++;
        bucket.last = value;
        bucket.unwrapped = unwrapped;
    }

    /** Returns all intervals that are over at `now` and removes them */
    public takeClosed(now: number): AggregateRow[] {
        for (const [dp, bucket] of this.buckets) {
            if (bucket.ts + AGG_INTERVAL <= now) {
                this.closed.push(this.toRow(dp, bucket));
                this.buckets.delete(dp);
            }
        }
        const rows = this.closed;
        this.closed = [];
        return rows;
    }

    /** Returns everything, also the running intervals (on unload) */
    public takeAll(): AggregateRow[] {
        for (const [dp, bucket] of this.buckets) {
            this.closed.push(this.toRow(dp, bucket));
        }
        this.buckets.clear();
        const rows = this.closed;
        this.closed = [];
        return rows;
    }

    /** Puts rows back that could not be written */
    public restore(rows: AggregateRow[]): void {
        this.closed = rows.concat(this.closed);
    }

    /** The intervals of a datapoint that are not written yet, also the running one */
    public pending(dp: number): AggregateRow[] {
        const rows = this.closed.filter(row => row.dp === dp);
        const bucket = this.buckets.get(dp);
        if (bucket) {
            rows.push(this.toRow(dp, bucket));
        }
        return rows;
    }

    /** All intervals that are not written yet, also the running ones */
    public pendingAll(): AggregateRow[] {
        const rows = [...this.closed];
        for (const [dp, bucket] of this.buckets) {
            rows.push(this.toRow(dp, bucket));
        }
        return rows;
    }

    /** Forgets a datapoint that is no longer recorded */
    public remove(dp: number): void {
        this.buckets.delete(dp);
        this.circles.delete(dp);
    }

    private toRow(dp: number, bucket: Bucket): AggregateRow {
        const avg = bucket.sum / bucket.count;
        const circle = this.circles.get(dp);
        if (circle) {
            const range = circularRange(bucket.min, bucket.max, circle);
            return {
                ts: bucket.ts,
                dp,
                min: range.min,
                max: range.max,
                avg: normalize(avg, circle),
                last: bucket.last,
            };
        }
        return { ts: bucket.ts, dp, min: bucket.min, max: bucket.max, avg, last: bucket.last };
    }
}
