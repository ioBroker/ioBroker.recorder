/*
 * In a redundant pair of js-controller the instance runs on both hosts and records everything into its own files.
 * js-controller remembers when a host was off, and gets the values of this time from the instance on the other host.
 */
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Values of the same kind, for the other host */
export interface RecordedSeries {
    /** ID, it is the same on both hosts */
    id: string;
}

/** One of its values */
export interface RecordedValue {
    /** Time in ms */
    ts: number;
}

/** A message that changes something, for the other host */
export type RecordedChange =
    /** All anomalies were acknowledged, or the one of a datapoint */
    { type: 'ack'; oid?: string; rule?: string } | { type: 'rebuildRuns' };

/** Access to the values of this host, see js-controller */
export interface RecordStore {
    /** Get everything there is */
    getSeries: () => Promise<RecordedSeries[]>;
    /** Get values in the order of their time, for the other host */
    read: (id: string, start: number, end: number, limit: number) => Promise<RecordedValue[]>;
    /** Store values of the other host, if they are not there yet */
    write: (series: RecordedSeries, values: RecordedValue[]) => Promise<void>;
    /** Until when all values are stored */
    getStoredUntil: () => number;
    /** From when on this host has all values after its start */
    getCompleteFrom: () => number;
    /** The files were created right now, so everything is missing */
    isNew: () => boolean;
    /** Do a change of the other host */
    applyChange: (change: RecordedChange) => Promise<void>;
}

/** The part of `adapter.redundancy` that is used here. The types of js-controller do not have it yet */
export interface PairInfo {
    /** `single` is a host without a pair */
    role?: 'single' | 'master' | 'slave';
    /** Address of this host, null without a pair */
    ownAddress?: string | null;
    /** Resolves as soon as this host is the master, on a host without a pair at once */
    whenActive?: () => Promise<void>;
    /** Get changes with `ack: false` on the slave too */
    receiveCommands?: () => void;
    /** Get the values of the times this host was off from the other one */
    syncRecords?: (store: RecordStore) => void;
    /** Tell the other host a change that only the instance on the master knows */
    changeRecords?: (change: RecordedChange) => void;
}

/** Which host writes the files of a directory */
const OWNER_FILE = 'host.json';

/**
 * Get what js-controller knows about the redundant pair
 *
 * @param adapter the adapter
 * @returns undefined with an older js-controller
 */
export function getPair(adapter: unknown): PairInfo | undefined {
    return (adapter as { redundancy?: PairInfo }).redundancy;
}

/**
 * As long as the instance only runs on the master, js-controller copies its files to the slave. A copy of a database that
 * is being written can be damaged, and is old anyway. So the slave starts with new files, and gets everything from the
 * instance on the master
 *
 * @param dataDir the directory of the instance
 * @param address address of this host
 * @param isSlave whether this host is the slave of the pair
 * @returns whether there was a copy
 */
export function claimDataDir(dataDir: string, address: string, isSlave: boolean): boolean {
    const file = join(dataDir, OWNER_FILE);
    let owner: unknown;
    try {
        owner = (JSON.parse(readFileSync(file, 'utf8')) as { address?: unknown }).address;
    } catch {
        // it was not used in a pair yet
    }
    if (owner === address) {
        return false;
    }
    const isCopy = isSlave && existsSync(dataDir);
    if (isCopy) {
        rmSync(dataDir, { recursive: true, force: true });
    }
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, JSON.stringify({ address }));
    return isCopy;
}
