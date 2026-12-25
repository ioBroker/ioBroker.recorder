/*
 * The devices whose runs are recorded: the recorded datapoints of one channel (or device) that tell
 * whether it runs (power, on/off, open/closed) and what it needs (power, energy counter).
 */
import type { RunSettings } from './run-tracker';
import { parentOf, translatedName } from './selection';
import type { DpInfo } from './types';

const MINUTE = 60_000;

export interface RunConfig {
    /** W */
    threshold: number;
    /** Minutes */
    pause: number;
    /** Minutes */
    min: number;
    /** Exceptions for single devices */
    rules: RunRule[];
    /** The runs of powerprint are imported: its states are no devices of their own */
    powerprint?: boolean;
}

const POWERPRINT = /^powerprint\.\d+\./;

/** One row of the table "Devices" in the settings */
export interface RunRule {
    /** ID of the channel, the device or one of its states */
    id: string;
    ignore: boolean;
    /** `null`: the general value */
    threshold: number | null;
    pause: number | null;
}

/** A datapoint of a device, and the factor to W or Wh */
export interface RunDp {
    dp: number;
    factor: number;
}

export interface RunDevice {
    /** ID of the channel or device */
    key: string;
    name: string;
    room: string | null;
    func: string | null;
    category: string | null;
    power: RunDp | null;
    active: RunDp | null;
    counter: RunDp | null;
    settings: RunSettings;
    /** Named in the settings: also if the power gets negative */
    forced: boolean;
}

const POWER_UNITS: Record<string, number> = { mW: 0.001, W: 1, kW: 1000, KW: 1000, MW: 1_000_000 };
const ENERGY_UNITS: Record<string, number> = { Wh: 1, wh: 1, kWh: 1000, kwh: 1000, KWh: 1000, MWh: 1_000_000 };

/** Power that is produced, stored or taken from the grid is no consumption of a device */
const NO_CONSUMER =
    /(^|[._\s-])(pv|solar|inverters?|batter(y|ies)|grid|feed-?in|produc\w*|generat\w*|export\w*)($|[._\s-])/i;
/** Extremes, limits and values of a period next to the current one */
const NO_CURRENT_VALUE = /max|min|limit|avg|average|mean|today|yesterday|week|month|year|apparent|reactive|return/i;

/** Categories in which on, open or alarm is the event itself, even if the device measures its power */
const SWITCH_CATEGORIES = new Set(['light', 'windowsDoors', 'security']);

function factorOf(unit: string | null, units: Record<string, number>): number | undefined {
    return unit ? units[unit.trim()] : undefined;
}

function lastPart(oid: string): string {
    return oid.substring(oid.lastIndexOf('.') + 1);
}

/** The best candidate: lowest rank, then the shortest ID */
function best(dps: DpInfo[], rank: (dp: DpInfo) => number | null): DpInfo | null {
    let found: { dp: DpInfo; rank: number } | null = null;
    for (const dp of dps) {
        const r = rank(dp);
        if (r === null) {
            continue;
        }
        if (
            !found ||
            r < found.rank ||
            (r === found.rank && (dp.oid.length - found.dp.oid.length || dp.oid.localeCompare(found.dp.oid)) < 0)
        ) {
            found = { dp, rank: r };
        }
    }
    return found?.dp ?? null;
}

function powerRank(dp: DpInfo): number | null {
    if (
        dp.type !== 'number' ||
        factorOf(dp.unit, POWER_UNITS) === undefined ||
        NO_CURRENT_VALUE.test(lastPart(dp.oid))
    ) {
        return null;
    }
    const role = dp.role || '';
    if (NO_CONSUMER.test(role) || !role.startsWith('value')) {
        return null;
    }
    return role === 'value.power' || role === 'value.power.consumed' ? 0 : 1;
}

function counterRank(dp: DpInfo): number | null {
    if (
        dp.type !== 'number' ||
        factorOf(dp.unit, ENERGY_UNITS) === undefined ||
        NO_CURRENT_VALUE.test(lastPart(dp.oid))
    ) {
        return null;
    }
    const role = dp.role || '';
    if (NO_CONSUMER.test(role)) {
        return null;
    }
    return /consum/.test(role) ? 0 : 1;
}

/** States that say "on", "open" or "alarm" */
function activeRank(dp: DpInfo): number | null {
    const role = dp.role || '';
    switch (dp.category) {
        case 'light':
            if (dp.type === 'boolean') {
                return role.startsWith('sensor') ? 0 : 1;
            }
            return dp.type === 'number' && /^(level|value)\.(dimmer|brightness)/.test(role) ? 2 : null;
        case 'sockets':
            return dp.type === 'boolean' ? (role.startsWith('sensor') ? 0 : 1) : null;
        case 'windowsDoors':
            // a window with states: 0 closed, 1 tilted, 2 open
            return dp.type === 'boolean' ? 0 : dp.type === 'number' && /window|door/.test(role) ? 1 : null;
        case 'security':
            return dp.type === 'boolean' && role.startsWith('sensor.alarm') ? 0 : null;
        case 'media':
            return dp.type === 'boolean' ? (role.startsWith('switch') ? 0 : 1) : null;
        case 'climate':
            return dp.type === 'boolean' && role.startsWith('switch.power') ? 0 : null;
        default:
            return null;
    }
}

/**
 * Some adapters have the switch and the measurement of one plug in two channels of a device
 * (HomeMatic): with exactly one of each, they are one device.
 */
function mergeChannels(
    groups: Map<string, DpInfo[]>,
    objects: Record<string, ioBroker.Object | null | undefined>,
): void {
    const byDevice = new Map<string, { power: string[]; active: string[] }>();
    for (const [key, dps] of groups) {
        const parent = parentOf(key);
        if (objects[parent]?.type !== 'device') {
            continue;
        }
        const power = dps.some(dp => powerRank(dp) !== null);
        const active = dps.some(dp => activeRank(dp) !== null);
        if (!power && !active) {
            continue;
        }
        let entry = byDevice.get(parent);
        if (!entry) {
            entry = { power: [], active: [] };
            byDevice.set(parent, entry);
        }
        if (power) {
            entry.power.push(key);
        }
        if (active) {
            entry.active.push(key);
        }
    }
    for (const { power, active } of byDevice.values()) {
        if (power.length === 1 && active.length === 1 && power[0] !== active[0]) {
            groups.get(active[0])!.push(...groups.get(power[0])!);
            groups.delete(power[0]);
        }
    }
}

/** True if a device of another adapter is ignored in the settings, by its ID or one of its states */
export function isIgnored(rules: RunRule[], key: string): boolean {
    return rules.some(rule => rule.ignore && (rule.id === key || rule.id.startsWith(`${key}.`)));
}

function ruleOf(rules: RunRule[], key: string, dps: DpInfo[]): RunRule | undefined {
    return rules.find(
        rule => rule.id === key || dps.some(dp => dp.oid === rule.id || dp.oid.startsWith(`${rule.id}.`)),
    );
}

/**
 * The devices with runs among the recorded datapoints. Only devices in a room or with a function:
 * the runs are grouped by them, and the raw states behind an alias would only double it.
 *
 * @param dps the recorded datapoints
 * @param objects the objects, for the names
 * @param lang language of the system
 * @param config the settings
 */
export function buildRunDevices(
    dps: Iterable<DpInfo>,
    objects: Record<string, ioBroker.Object | null | undefined>,
    lang: ioBroker.Languages,
    config: RunConfig,
): Map<string, RunDevice> {
    const groups = new Map<string, DpInfo[]>();
    for (const dp of dps) {
        if (config.powerprint && POWERPRINT.test(dp.oid)) {
            continue;
        }
        const key = parentOf(dp.oid);
        const group = groups.get(key);
        if (group) {
            group.push(dp);
        } else {
            groups.set(key, [dp]);
        }
    }
    mergeChannels(groups, objects);

    const devices = new Map<string, RunDevice>();
    for (const [key, group] of groups) {
        const room = group.find(dp => dp.room)?.room ?? null;
        const func = group.find(dp => dp.func)?.func ?? null;
        if (!room && !func) {
            continue;
        }
        const rule = ruleOf(config.rules, key, group);
        if (rule?.ignore) {
            continue;
        }
        const active = best(group, activeRank);
        const bySwitch = !!active && SWITCH_CATEGORIES.has(active.category || '');
        const power = !rule && !bySwitch && NO_CONSUMER.test(key) ? null : best(group, powerRank);
        if (!power && !active) {
            continue;
        }
        const counter = best(group, counterRank);
        const counterFactor = counter ? factorOf(counter.unit, ENERGY_UNITS)! : 1;
        const kind = power && !bySwitch ? 'power' : 'switch';
        devices.set(key, {
            key,
            name: translatedName(objects[key]?.common?.name, lang) || (active ?? power)!.name || lastPart(key),
            room,
            func,
            category: active?.category ?? 'energy',
            power: power ? { dp: power.id, factor: factorOf(power.unit, POWER_UNITS)! } : null,
            active: active ? { dp: active.id, factor: 1 } : null,
            counter: counter ? { dp: counter.id, factor: counterFactor } : null,
            settings: {
                kind,
                threshold: rule?.threshold ?? config.threshold,
                pause: kind === 'power' ? (rule?.pause ?? config.pause) * MINUTE : 0,
                min: kind === 'power' ? config.min * MINUTE : 0,
                coarseCounter: counterFactor >= 1000,
            },
            forced: !!rule,
        });
    }
    return devices;
}
