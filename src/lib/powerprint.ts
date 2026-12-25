/*
 * The devices of ioBroker.powerprint: it recognizes single consumers in the power of the whole house
 * and knows every run of them. Here only what it answers is translated; `RunService.importDevices` stores it.
 */

/** A finished run of another adapter */
export interface ImportedRun {
    start: number;
    end: number;
    /** Wh */
    energy: number | null;
    /** W */
    maxPower: number | null;
}

/** A device whose runs come from another adapter */
export interface ImportedDevice {
    /** ID of the device object, e.g. "powerprint.0.devices.kettle" */
    key: string;
    name: string;
    /** All runs the other adapter still knows */
    runs: ImportedRun[];
    /** It is on at the moment */
    running: { start: number; power: number } | null;
}

export interface ImportedDevices {
    /**
     * End of the oldest run the other adapter knows, `null` without any. It forgets the runs in the
     * order of their ends: what ended before is only stored here
     */
    since: number | null;
    devices: ImportedDevice[];
}

/** `sendTo` with a timeout */
export type Ask = (command: string, message: Record<string, unknown>) => Promise<unknown>;

/** At most so many runs are answered by `getRuns` */
const MAX_RUNS = 1000;

interface PowerprintRun {
    start?: unknown;
    end?: unknown;
    power?: unknown;
    energy?: unknown;
}

function isTime(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function toAmount(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function toRuns(answer: unknown): ImportedRun[] {
    const { runs, error } = (answer ?? {}) as { runs?: PowerprintRun[]; error?: unknown };
    if (!Array.isArray(runs)) {
        throw new Error(typeof error === 'string' ? error : 'getRuns: unexpected answer');
    }
    const result: ImportedRun[] = [];
    for (const run of runs) {
        if (isTime(run?.start) && isTime(run.end) && run.end > run.start) {
            result.push({
                start: run.start,
                end: run.end,
                energy: toAmount(run.energy),
                maxPower: toAmount(run.power),
            });
        }
    }
    return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

/** The end of the run that ended first; `null` without runs */
export function firstEnd(runs: ImportedRun[]): number | null {
    return runs.length ? runs.reduce((end, run) => Math.min(end, run.end), Infinity) : null;
}

/**
 * Reads the confirmed devices with their runs. Runs without a device are left out: nobody knows what
 * they were.
 *
 * @param instance e.g. "powerprint.0"
 * @param ask sends a command to the instance
 */
export async function readPowerprint(instance: string, ask: Ask): Promise<ImportedDevices> {
    const overview = (await ask('getOverview', {})) as { devices?: unknown; error?: unknown } | null;
    if (!Array.isArray(overview?.devices)) {
        throw new Error(typeof overview?.error === 'string' ? overview.error : 'getOverview: unexpected answer');
    }
    const all = toRuns(await ask('getRuns', { limit: MAX_RUNS }));
    const devices: ImportedDevice[] = [];
    for (const device of overview.devices as Record<string, unknown>[]) {
        const id = device?.id;
        if (typeof id !== 'string' || !id) {
            continue;
        }
        devices.push({
            key: `${instance}.devices.${id}`,
            name: typeof device.name === 'string' && device.name ? device.name : id,
            runs: toRuns(await ask('getRuns', { deviceId: id, limit: MAX_RUNS })),
            running:
                device.on === true && isTime(device.lastStart)
                    ? { start: device.lastStart, power: toAmount(device.power) ?? 0 }
                    : null,
        });
    }
    return { since: firstEnd(all), devices };
}
