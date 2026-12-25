import { toTimestamp } from './history';
import type { RunStore, StoredDevice, StoredRun } from './run-store';
import type { RunEntry, RunGroup, RunGroupBy, RunsAnswer, RunsRequest, RunSums } from './run-types';
import { toList } from './walk';

const DAY = 86_400_000;
const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 10_000;

const GROUP_BY: RunGroupBy[] = ['room', 'func', 'device', 'day', 'category'];

/** A run that is not over yet; `end` is the time up to which it is counted */
export type OpenRunRow = StoredRun & { open: true };

/** The names in `dp.room` / `dp.func`, which holds several ones separated by commas */
export function splitNames(names: string | null): string[] {
    return (names || '')
        .split(',')
        .map(name => name.trim())
        .filter(Boolean);
}

function matchesNames(own: string | null, wanted: string[] | undefined): boolean {
    return !wanted || splitNames(own).some(name => wanted.includes(name.toLowerCase()));
}

/** Local day as "2026-12-25" */
export function dayKey(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function emptySums(): RunSums {
    return { count: 0, running: 0, duration: 0, energy: null, cost: null };
}

function addTo(sums: RunSums, run: StoredRun, open: boolean): void {
    if (!run.continued) {
        sums.count++;
    }
    if (open) {
        sums.running++;
    }
    sums.duration += run.end - run.start;
    if (run.energy !== null) {
        sums.energy = (sums.energy ?? 0) + run.energy / 1000;
    }
    if (run.cost !== null) {
        sums.cost = (sums.cost ?? 0) + run.cost;
    }
}

function entryOf(run: StoredRun, device: StoredDevice, open: boolean): RunEntry {
    const entry: RunEntry = {
        device: device.key,
        name: device.name,
        room: device.room,
        func: device.func,
        category: device.category,
        start: run.start,
        end: open ? null : run.end,
        duration: run.end - run.start,
        energy: run.energy === null ? null : run.energy / 1000,
        cost: run.cost,
        maxPower: run.maxPower,
    };
    if (run.continued) {
        entry.continued = true;
    }
    if (run.approx) {
        entry.approx = true;
    }
    if (device.kind === 'estimated') {
        entry.estimated = true;
    }
    return entry;
}

/** The groups a run belongs to: a device in two rooms counts in both */
function groupKeys(groupBy: RunGroupBy, run: StoredRun, device: StoredDevice): string[] {
    switch (groupBy) {
        case 'day':
            return [dayKey(run.start)];
        case 'device':
            return [device.key];
        case 'category':
            return [device.category || ''];
        default: {
            const names = splitNames(groupBy === 'room' ? device.room : device.func);
            return names.length ? names : [''];
        }
    }
}

function sortGroups(groups: RunGroup[], groupBy: RunGroupBy): RunGroup[] {
    if (groupBy === 'day') {
        return groups.sort((a, b) => (a.key < b.key ? 1 : -1));
    }
    // the biggest consumers first, then by the time they ran
    return groups.sort(
        (a, b) => (b.energy ?? -1) - (a.energy ?? -1) || b.duration - a.duration || a.name.localeCompare(b.name),
    );
}

/**
 * `getRuns`: the runs that started in a period, with sums. A run counts for the period and the day
 * it started in, so the sums of successive periods never count one twice.
 *
 * @param store the finished runs
 * @param running the runs that are not over yet
 * @param request the filters
 * @param currency symbol of the currency
 * @param now the time
 */
export function queryRuns(
    store: RunStore,
    running: OpenRunRow[],
    request: RunsRequest | null | undefined,
    currency: string,
    now: number,
): RunsAnswer {
    const started = Date.now();
    let end = toTimestamp(request?.end) ?? now;
    let start = toTimestamp(request?.start) ?? end - DAY;
    if (start > end) {
        [start, end] = [end, start];
    }
    const groupBy = GROUP_BY.find(g => g === request?.groupBy);
    if (request?.groupBy && !groupBy) {
        throw new Error(`groupBy must be one of ${GROUP_BY.join(', ')}`);
    }
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(request?.limit)) || DEFAULT_LIMIT));

    const rooms = toList(request?.room)?.map(r => r.toLowerCase());
    const funcs = toList(request?.func)?.map(f => f.toLowerCase());
    const categories = toList(request?.category)?.map(c => c.toLowerCase());
    const keys = toList(request?.device);
    const devices = new Map<number, StoredDevice>();
    const all = store.listDevices();
    for (const device of all) {
        if (
            matchesNames(device.room, rooms) &&
            matchesNames(device.func, funcs) &&
            (!categories || categories.includes((device.category || '').toLowerCase())) &&
            (!keys || keys.includes(device.key))
        ) {
            devices.set(device.id, device);
        }
    }

    const finished = store.readRuns(start, end + 1, devices.size === all.length ? undefined : [...devices.keys()]);
    const open = new Set<StoredRun>(
        running.filter(run => devices.has(run.dev) && run.start >= start && run.start <= end),
    );
    const rows = [...open, ...finished].sort((a, b) => b.start - a.start);

    const total = emptySums();
    const groups = new Map<string, RunGroup>();
    const runs: RunEntry[] = [];
    for (const run of rows) {
        const device = devices.get(run.dev);
        if (!device) {
            continue;
        }
        const isOpen = open.has(run);
        addTo(total, run, isOpen);
        if (groupBy) {
            for (const key of groupKeys(groupBy, run, device)) {
                let group = groups.get(key);
                if (!group) {
                    group = { key, name: groupBy === 'device' ? device.name : key, ...emptySums() };
                    groups.set(key, group);
                }
                addTo(group, run, isOpen);
            }
        }
        if (runs.length < limit) {
            runs.push(entryOf(run, device, isOpen));
        }
    }

    const answer: RunsAnswer = {
        start,
        end,
        runs,
        total,
        more: rows.length > runs.length,
        currency,
        ms: Date.now() - started,
    };
    if (groupBy) {
        answer.groups = sortGroups([...groups.values()], groupBy);
    }
    return answer;
}
