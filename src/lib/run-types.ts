/**
 * Answers of the commands of the runs (`getRuns`, `getRunDevices`): when which device was on, for how
 * long, and what it needed. Only types: the admin tab (`src-tab`) imports this file as well.
 */

/** What the runs are grouped by */
export type RunGroupBy = 'room' | 'func' | 'device' | 'day' | 'category';

/**
 * How the runs of a device are detected: by its power, by a state such as on/off or open/closed, or
 * by powerprint in the power of the whole house
 */
export type RunKind = 'power' | 'switch' | 'estimated';

/** `getRuns`: the runs that started in a period */
export interface RunsRequest {
    /** Default: `end` - 24 hours */
    start?: number | string;
    /** Default: now */
    end?: number | string;
    /** Room names, one or several */
    room?: string | string[];
    /** Function names, one or several */
    func?: string | string[];
    /** Category keys, e.g. "sockets" */
    category?: string | string[];
    /** Devices: the ID of the channel or device, as in `getRunDevices` */
    device?: string | string[];
    /** Also answer with the sums per room, function, device, category or day */
    groupBy?: RunGroupBy;
    /** Default 1000, at most 10000: the newest ones. The sums always count all runs. */
    limit?: number;
}

/** One run: from switching on to switching off */
export interface RunEntry {
    /** ID of the channel or device */
    device: string;
    name: string;
    room: string | null;
    func: string | null;
    category: string | null;
    start: number;
    /** `null`: still running */
    end: number | null;
    /** ms; of a running one until now */
    duration: number;
    /** kWh; `null`: the device has no measurement */
    energy: number | null;
    /** In the currency of the system; `null`: no measurement or no price known */
    cost: number | null;
    /** The highest power in W */
    maxPower: number | null;
    /** Continuation of a run that is split at midnight because it lasts for days */
    continued?: true;
    /** Not measured: recognized by powerprint in the power of the whole house */
    estimated?: true;
    /** Computed from the recording: start, end and energy are only as exact as its 5 minute values */
    approx?: true;
}

/** Sums over runs */
export interface RunSums {
    /** Number of runs; the continuation of a run after midnight does not count */
    count: number;
    running: number;
    /** ms */
    duration: number;
    /** kWh; `null`: nothing measured */
    energy: number | null;
    cost: number | null;
}

export interface RunGroup extends RunSums {
    /** Room, function or category; ID of the device; local day as "2026-12-25"; '' = without one */
    key: string;
    /** Text for the key: the name of the device, else the key */
    name: string;
}

export interface RunsAnswer {
    start: number;
    end: number;
    /** Newest first */
    runs: RunEntry[];
    /** Only with `groupBy`. A device in two rooms counts in both, but only once in `total`. */
    groups?: RunGroup[];
    total: RunSums;
    /** There were more than `limit` runs */
    more: boolean;
    /** Symbol of the currency, e.g. "€" */
    currency: string;
    ms: number;
    error?: string;
}

/** A device whose runs are recorded */
export interface RunDeviceEntry {
    device: string;
    name: string;
    room: string | null;
    func: string | null;
    category: string | null;
    /** How a run is detected */
    kind: RunKind;
    /** True if the energy is known */
    measured: boolean;
    /** False: not recorded anymore, but there are runs of it */
    active: boolean;
    running: boolean;
}

export interface RunDevicesAnswer {
    devices: RunDeviceEntry[];
    /** Start of the oldest run, `null` if there is none */
    first: number | null;
    /** The runs of the past are still being computed from the recording */
    busy: boolean;
    /** A price is set */
    price: boolean;
    currency: string;
    error?: string;
}
