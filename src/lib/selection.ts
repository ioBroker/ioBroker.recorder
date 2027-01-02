import ChannelDetector, { type DetectOptions, Types } from '@iobroker/type-detector';

import {
    CATEGORIES,
    ENERGY_STATES,
    boatScopeOf,
    categoryOfRole,
    categoryOfType,
    isAdapterSetting,
    isBoatRole,
    isBoatValue,
    isForecast,
    isNegativeRole,
    type CategoryKey,
    type CategoryMode,
} from './categories';
import { PatternList } from './patterns';
import { DpClass, type DpDefinition, type RateInfo } from './types';
import { valueTypeOf } from './values';

/** Settings of the per-state dialog (`common.custom[recorder.0]`) */
export interface RecorderCustom {
    enabled?: boolean;
    /** always: record even if the automatic selection does not; exclude: never record; auto: as selected */
    mode?: 'always' | 'exclude' | 'auto';
    /** auto: frequency filter and classification; all: every change; aggregate: 5 minute aggregates */
    filter?: 'auto' | 'all' | 'aggregate';
}

export interface SelectionConfig {
    categories: Record<CategoryKey, CategoryMode>;
    /** Only states that belong (directly or by their channel/device) to a room or function */
    requireEnum: boolean;
    includePatterns: string[];
    excludePatterns: string[];
    /** e.g. `recorder.0`: never recorded itself, and the key of the per-state settings */
    ownNamespace: string;
    lang: ioBroker.Languages;
    /** Measured rates of datapoints by object ID (only the high-frequency ones are needed) */
    rates?: Map<string, RateInfo>;
    /** Changes per minute above which a datapoint that cannot be aggregated is not recorded */
    extremeRate?: number;
}

/** A selected datapoint with the reason, why it was selected */
export interface SelectedDp extends DpDefinition {
    reason: string;
}

export interface SelectionResult {
    selected: Map<string, SelectedDp>;
    /** Number of state objects examined */
    examined: number;
    /** States found by the automatic levels but dropped, by reason */
    dropped: Record<string, number>;
    durationMs: number;
}

/** Room and function names of an object */
interface EnumInfo {
    rooms: string[];
    funcs: string[];
}

/** A candidate found by the automatic levels (type detector or role) */
export interface Candidate {
    category: CategoryKey;
    devType: string | null;
    reason: string;
}

/** Roles of stand-alone states that cannot describe a device; the detector is not called for them */
const MEANINGLESS_ROLES = new Set(['', 'state', 'value', 'text', 'json', 'url', 'html', 'list', 'date', 'media']);

export function parentOf(id: string): string {
    const pos = id.lastIndexOf('.');
    return pos === -1 ? '' : id.substring(0, pos);
}

/** Reads a possibly translated name in the system language */
export function translatedName(name: ioBroker.StringOrTranslated | undefined, lang: ioBroker.Languages): string | null {
    if (!name) {
        return null;
    }
    if (typeof name === 'string') {
        return name;
    }
    return name[lang] || name.en || Object.values(name).find(v => typeof v === 'string' && v) || null;
}

/** "ON_SET", "on set" and "On-Set" are the same name */
function normalizeName(name: string): string {
    return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function sameName(a: string, b: string): boolean {
    return normalizeName(a) === normalizeName(b);
}

/**
 * The name of a state for the journal and the tiles. Many states are only called like the last part
 * of their ID ("SET", "ACTUAL", "temperatureC"); they get the name of their channel or device in
 * front: the first one that says more than its own ID part ("Channel Relay0" does not), else the
 * name of the channel.
 */
export function displayName(
    id: string,
    objects: Record<string, ioBroker.Object | null | undefined>,
    lang: ioBroker.Languages,
): string | null {
    const last = id.substring(id.lastIndexOf('.') + 1);
    const own = translatedName(objects[id]?.common?.name, lang);
    if (own && !sameName(own, last)) {
        return own;
    }
    let fallback: string | null = null;
    let parent = parentOf(id);
    // channel and device; not the adapter instance
    for (let level = 0; level < 2 && parent.split('.').length > 2; level++) {
        const part = parent.substring(parent.lastIndexOf('.') + 1);
        const name = translatedName(objects[parent]?.common?.name, lang) || part;
        if (!normalizeName(name).includes(normalizeName(part))) {
            return `${name} ${own || last}`;
        }
        fallback ??= name;
        parent = parentOf(parent);
    }
    return fallback ? `${fallback} ${own || last}` : own;
}

/**
 * Initial storage class from the object and the category mode. Milestone 3 refines it by measuring
 * the rate of changes.
 */
export function initialClass(common: ioBroker.StateCommon, mode: CategoryMode | undefined): DpClass {
    if (common.type === 'number' && !common.states) {
        return mode === 'aggregated' ? DpClass.Aggregated : DpClass.Continuous;
    }
    return DpClass.Discrete;
}

/**
 * The class of a selected datapoint: from the type and the category mode, then the per-state
 * setting `filter`, then the measured rate. A number without `states` that changes too often is
 * aggregated; anything else is only dropped at the extreme rate.
 */
function classify(
    id: string,
    common: ioBroker.StateCommon,
    mode: CategoryMode | undefined,
    custom: RecorderCustom | undefined,
    config: SelectionConfig,
): { cls: DpClass; note?: string } {
    const aggregatable = common.type === 'number' && !common.states;
    const filter = custom?.enabled ? custom.filter : undefined;
    if (filter === 'all') {
        return { cls: DpClass.Discrete, note: 'every change (custom)' };
    }
    if (filter === 'aggregate' && aggregatable) {
        return { cls: DpClass.Aggregated, note: 'aggregated (custom)' };
    }
    const cls = initialClass(common, mode);
    const rate = config.rates?.get(id);
    if (rate?.high && cls !== DpClass.Aggregated) {
        if (aggregatable) {
            return { cls: DpClass.Aggregated, note: `${rate.perMin}/min: aggregated` };
        }
        if (config.extremeRate && rate.perMin > config.extremeRate) {
            return { cls: DpClass.Discarded, note: `${rate.perMin}/min: discarded` };
        }
    }
    return { cls };
}

export function buildEnumIndex(
    objects: Record<string, ioBroker.Object>,
    lang: ioBroker.Languages,
): Map<string, EnumInfo> {
    const index = new Map<string, EnumInfo>();
    for (const [id, obj] of Object.entries(objects)) {
        if (obj?.type !== 'enum') {
            continue;
        }
        const isRoom = id.startsWith('enum.rooms.');
        if (!isRoom && !id.startsWith('enum.functions.')) {
            continue;
        }
        const name = translatedName(obj.common?.name, lang) || id.split('.').pop() || id;
        for (const member of obj.common?.members || []) {
            let info = index.get(member);
            if (!info) {
                info = { rooms: [], funcs: [] };
                index.set(member, info);
            }
            const list = isRoom ? info.rooms : info.funcs;
            // two enums with the same name, or a member listed twice
            if (!list.includes(name)) {
                list.push(name);
            }
        }
    }
    return index;
}

/** Rooms and functions of a state: its own, else those of its channel, else those of its device */
export function enumsOf(id: string, index: Map<string, EnumInfo>): EnumInfo {
    const result: EnumInfo = { rooms: [], funcs: [] };
    let current = id;
    // state, channel, device - an adapter instance (two segments) is not a member that counts
    for (let level = 0; level < 3 && current.split('.').length > 2; level++) {
        const info = index.get(current);
        if (info) {
            if (!result.rooms.length) {
                result.rooms = info.rooms;
            }
            if (!result.funcs.length) {
                result.funcs = info.funcs;
            }
        }
        if (result.rooms.length && result.funcs.length) {
            break;
        }
        current = parentOf(current);
    }
    return result;
}

/** Direct children of `id` in the sorted `keys` (binary search for the first one) */
function directChildren(keys: string[], id: string): string[] {
    const prefix = `${id}.`;
    let low = 0;
    let high = keys.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (keys[mid] < prefix) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    const children: string[] = [];
    for (let i = low; i < keys.length && keys[i].startsWith(prefix); i++) {
        if (!keys[i].includes('.', prefix.length)) {
            children.push(keys[i]);
        }
    }
    return children;
}

function isOwnOrSystem(id: string, ownNamespace: string): boolean {
    return id.startsWith('system.') || id === ownNamespace || id.startsWith(`${ownNamespace}.`);
}

/** The ID an alias reads from */
export function aliasTarget(obj: ioBroker.StateObject): string | null {
    const alias = (obj.common as { alias?: { id?: string | { read?: string } } }).alias;
    if (!alias?.id) {
        return null;
    }
    return typeof alias.id === 'string' ? alias.id : alias.id.read || null;
}

/** Value types js-controller converts the value of an alias to (`applyAliasConvenienceConversion`) */
const CONVERTED_TYPES = new Set(['boolean', 'number', 'string']);

/**
 * Whether js-controller scales between the two (`applyAliasAutoScaling`): both are numbers, only `percent` has
 * the unit %, and `other` has min and max. With min 0 and max 100 the scaling leaves the value as it is.
 */
function scalesPercent(percent: ioBroker.StateCommon, other: ioBroker.StateCommon): boolean {
    return (
        percent.type === 'number' &&
        percent.unit === '%' &&
        other.type === 'number' &&
        other.unit !== '%' &&
        other.min !== undefined &&
        other.max !== undefined &&
        !(other.min === 0 && other.max === 100)
    );
}

/**
 * The ID an alias reads from, if the alias carries the values of that state unchanged. On the way
 * js-controller may change the value (`formatAliasValue`): by a read function, by converting it to the
 * type of the alias, or by scaling it to or from %. Then the alias and its target are two different curves.
 */
export function faithfulAliasTarget(
    obj: ioBroker.StateObject,
    objects: Record<string, ioBroker.Object>,
): string | null {
    const target = aliasTarget(obj);
    const source = target ? objects[target] : undefined;
    if (!target || source?.type !== 'state' || !source.common) {
        return null;
    }
    const alias = obj.common;
    const original = source.common as ioBroker.StateCommon;
    if ((alias as { alias?: { read?: string } }).alias?.read) {
        return null;
    }
    if (alias.type && CONVERTED_TYPES.has(alias.type) && alias.type !== original.type) {
        return null;
    }
    if (scalesPercent(alias, original) || scalesPercent(original, alias)) {
        return null;
    }
    return target;
}

function isUnit(unit: string | null, units: string[]): boolean {
    return !!unit && units.includes(unit.replace(/\s/g, ''));
}

const FAHRENHEIT = ['°F', '℉'];
const CELSIUS = ['°C', '℃'];

/**
 * The selected state in °C that carries the same temperature as the state `id` in °F: a sibling whose
 * last ID part differs only by C instead of F (`temperatureF` / `temperatureC`, `temperature100F` /
 * `temperature100C`, `temp_f` / `temp_c`).
 */
function celsiusTwin(id: string, dp: SelectedDp, selected: Map<string, SelectedDp>): string | null {
    if (!isUnit(dp.unit, FAHRENHEIT)) {
        return null;
    }
    const start = id.lastIndexOf('.') + 1;
    for (let i = start; i < id.length; i++) {
        const char = id[i];
        if (char !== 'F' && char !== 'f') {
            continue;
        }
        const twin = `${id.substring(0, i)}${char === 'F' ? 'C' : 'c'}${id.substring(i + 1)}`;
        if (isUnit(selected.get(twin)?.unit ?? null, CELSIUS)) {
            return twin;
        }
    }
    return null;
}

/** A state found by the type detector */
interface DetectedState extends Candidate {
    id: string;
}

/** Categories whose values weather adapters also give as a forecast */
const FORECAST_CATEGORIES = new Set<CategoryKey>(['weather', 'climate']);

/** After this many detector calls, `update()` gives the event loop a chance */
const DETECT_CHUNK = 200;

/**
 * Level 1: the type detector. Every channel, every device with direct states and every stand-alone
 * state is examined; each state is assigned to the first control it is found in.
 *
 * The detection depends only on the objects, not on the configuration, and it is the expensive
 * part of the selection (about 0.6 s for 40,000 states on a desktop CPU). So the results are kept
 * per examined object; after object changes only the changed objects, their channels and their
 * devices are examined again.
 */
export class DeviceDetection {
    /** Results per examined object (channel, device or stand-alone state) */
    private readonly results = new Map<string, DetectedState[]>();
    private readonly dirty = new Set<string>();
    private full = true;

    public constructor(private readonly ownNamespace: string) {}

    /** Marks an object as changed (or deleted) */
    public invalidate(id: string): void {
        if (id.startsWith('enum.')) {
            // some patterns of the detector use the function enums
            this.full = true;
        } else {
            this.dirty.add(id);
        }
    }

    /**
     * Brings the results up to date and returns the detected states by state ID.
     *
     * @param objects all objects of the selection
     * @param keys sorted IDs of `objects`
     * @param pause called between chunks of detections, e.g. to give the event loop a chance
     */
    public async update(
        objects: Record<string, ioBroker.Object>,
        keys: string[],
        pause?: () => Promise<void>,
    ): Promise<Map<string, Candidate>> {
        keys = DeviceDetection.visible(keys);
        const todo = this.prepare(objects, keys);
        const detect = this.createDetect(objects, keys);
        for (let i = 0; i < todo.length; i++) {
            detect(todo[i]);
            if (pause && i % DETECT_CHUNK === DETECT_CHUNK - 1) {
                await pause();
            }
        }
        return this.byState(keys);
    }

    /** Synchronous variant of `update()` */
    public updateSync(objects: Record<string, ioBroker.Object>, keys: string[]): Map<string, Candidate> {
        keys = DeviceDetection.visible(keys);
        const todo = this.prepare(objects, keys);
        const detect = this.createDetect(objects, keys);
        for (const id of todo) {
            detect(id);
        }
        return this.byState(keys);
    }

    /**
     * The detector does not see the settings of adapters: it would take `#includeInAllQuery` for the switch of
     * the device and miss the real one.
     */
    private static visible(keys: string[]): string[] {
        return keys.filter(id => !isAdapterSetting(id));
    }

    /** Returns the IDs that have to be examined and forgets their old results */
    private prepare(objects: Record<string, ioBroker.Object>, keys: string[]): string[] {
        const parentsWithStates = new Set<string>();
        for (const id of keys) {
            if (objects[id]?.type === 'state') {
                parentsWithStates.add(parentOf(id));
            }
        }
        let affected: Iterable<string>;
        if (this.full) {
            this.results.clear();
            affected = keys;
        } else {
            const set = new Set<string>();
            for (const id of this.dirty) {
                // the object itself, its channel and its device
                let current = id;
                for (let level = 0; current && level < 3; level++) {
                    set.add(current);
                    current = parentOf(current);
                }
                // a deleted or changed channel/device turns its states into stand-alone states or back
                if (objects[id]?.type !== 'state') {
                    for (const child of directChildren(keys, id)) {
                        set.add(child);
                    }
                }
            }
            for (const id of set) {
                this.results.delete(id);
            }
            affected = set;
        }
        this.full = false;
        this.dirty.clear();

        const todo: string[] = [];
        for (const id of affected) {
            if (this.isCandidate(objects, id, parentsWithStates)) {
                todo.push(id);
            }
        }
        return todo;
    }

    private isCandidate(objects: Record<string, ioBroker.Object>, id: string, parentsWithStates: Set<string>): boolean {
        const obj = objects[id];
        if (!obj || isOwnOrSystem(id, this.ownNamespace) || isAdapterSetting(id)) {
            return false;
        }
        if (obj.type === 'channel') {
            return true;
        }
        if (obj.type === 'device') {
            return parentsWithStates.has(id);
        }
        if (obj.type === 'state') {
            const parentType = objects[parentOf(id)]?.type;
            if (parentType === 'channel' || parentType === 'device') {
                return false;
            }
            const role = obj.common?.role || '';
            return !MEANINGLESS_ROLES.has(role) && !isNegativeRole(role) && !role.startsWith('indicator');
        }
        return false;
    }

    /** A detect function with a fresh detector: the detector caches its results per ID */
    private createDetect(objects: Record<string, ioBroker.Object>, keys: string[]): (id: string) => void {
        const detector = new ChannelDetector();
        const options: DetectOptions = {
            objects,
            id: '',
            _keysOptional: keys,
            _keysOptionalSorted: true,
            ignoreIndicators: ['UNREACH_STICKY'],
            excludedTypes: [Types.info],
        };
        return (id: string): void => {
            const parentType = objects[parentOf(id)]?.type;
            options.id = id;
            options._usedIdsOptional = [];
            options.detectOnlyChannel = parentType === 'channel' || parentType === 'device';
            let controls: ReturnType<ChannelDetector['detect']>;
            try {
                controls = detector.detect(options);
            } catch {
                // a broken object must not stop the selection
                return;
            }
            const found: DetectedState[] = [];
            for (const control of controls || []) {
                const category = categoryOfType(control.type);
                for (const state of control.states) {
                    if (!state.id) {
                        continue;
                    }
                    const reason = `Type detector: ${control.type}.${state.name}`;
                    if (ENERGY_STATES.includes(state.name)) {
                        found.push({ id: state.id, category: 'energy', devType: control.type, reason });
                    } else if (category?.states.includes(state.name)) {
                        found.push({ id: state.id, category: category.key, devType: control.type, reason });
                    }
                }
            }
            if (found.length) {
                this.results.set(id, found);
            }
        };
    }

    /** The results by state ID; a state found in several controls keeps the first one (in ID order) */
    private byState(keys: string[]): Map<string, Candidate> {
        const candidates = new Map<string, Candidate>();
        for (const id of keys) {
            for (const state of this.results.get(id) || []) {
                if (!candidates.has(state.id)) {
                    candidates.set(state.id, {
                        category: state.category,
                        devType: state.devType,
                        reason: state.reason,
                    });
                }
            }
        }
        return candidates;
    }
}

/**
 * The instances that are a boat: they have a state with a role that only the instruments of a boat give (speed through
 * the water, depth ...). Their wind, heading, speeds and position belong to the category "navigation".
 *
 * @param objects all objects
 * @param keys their IDs
 * @param ownNamespace the namespace of this instance
 */
export function boatScopes(
    objects: Record<string, ioBroker.Object>,
    keys: string[],
    ownNamespace: string,
): Set<string> {
    const scopes = new Set<string>();
    for (const id of keys) {
        const obj = objects[id];
        if (obj?.type === 'state' && isBoatRole(obj.common?.role) && !isOwnOrSystem(id, ownNamespace)) {
            scopes.add(boatScopeOf(id));
        }
    }
    return scopes;
}

/**
 * Computes which states are recorded. Four levels, a later one overrides an earlier one:
 *
 * 1. type detector: detected devices and the meaning of their states give the category
 * 2. enums: with `requireEnum` only states in a room or function
 * 3. roles: positive list for states without a detected device, negative list for all; settings of adapters
 *    and weather forecasts are left out
 * 4. manual rules: include and exclude patterns, then the per-state setting `common.custom`
 *
 * @param objects all objects of the types state, channel, device, folder and enum
 * @param config the configuration
 * @param detected result of `DeviceDetection`; computed here if not given
 * @param keys sorted IDs of `objects`, if already known
 */
export function computeSelection(
    objects: Record<string, ioBroker.Object>,
    config: SelectionConfig,
    detected?: Map<string, Candidate>,
    keys: string[] = Object.keys(objects).sort(),
): SelectionResult {
    const start = Date.now();
    const enumIndex = buildEnumIndex(objects, config.lang);
    detected ||= new DeviceDetection(config.ownNamespace).updateSync(objects, keys);
    const include = new PatternList(config.includePatterns);
    const exclude = new PatternList(config.excludePatterns);

    const selected = new Map<string, SelectedDp>();
    const dropped: Record<string, number> = {};
    const drop = (reason: string): void => {
        dropped[reason] = (dropped[reason] || 0) + 1;
    };
    const aliasTargets = new Map<string, string>();
    const boats = boatScopes(objects, keys, config.ownNamespace);
    // States the user named one by one (include rule without wildcard or per-state setting): they are
    // recorded even if another state carries the same values. A wildcard is no such choice.
    const namedByUser = new Set<string>();
    let examined = 0;

    for (const id of keys) {
        const obj = objects[id];
        if (obj?.type !== 'state' || !obj.common) {
            continue;
        }
        examined++;
        if (id === config.ownNamespace || id.startsWith(`${config.ownNamespace}.`)) {
            continue;
        }
        const common = obj.common;
        const role = common.role || '';

        // levels 1 and 3: automatic candidates
        let candidate: Candidate | null = null;
        if (!isOwnOrSystem(id, config.ownNamespace)) {
            candidate = detected.get(id) || null;
            if (!candidate) {
                const category = categoryOfRole(role);
                if (category) {
                    candidate = { category: category.key, devType: null, reason: `Role ${role}` };
                } else if (boats.has(boatScopeOf(id)) && isBoatValue(role, common.unit, common.type)) {
                    const what = role && role !== 'state' && role !== 'value' ? `Role ${role}` : `Unit ${common.unit}`;
                    candidate = { category: 'navigation', devType: null, reason: `${what} of a boat` };
                }
            }
            if (isAdapterSetting(id)) {
                drop('setting of an adapter');
                candidate = null;
            }
            if (candidate && FORECAST_CATEGORIES.has(candidate.category) && isForecast(id, role)) {
                drop('weather forecast');
                candidate = null;
            }
            if (candidate && isNegativeRole(role)) {
                drop('negative role');
                candidate = null;
            }
            if (candidate && common.read === false) {
                drop('not readable');
                candidate = null;
            }
            if (candidate && config.categories[candidate.category] === 'off') {
                drop(`category ${candidate.category} off`);
                candidate = null;
            }
        }

        const enums = enumsOf(id, enumIndex);
        // level 2
        if (candidate && config.requireEnum && !enums.rooms.length && !enums.funcs.length) {
            drop('no room or function');
            candidate = null;
        }

        // level 4
        let reason = candidate?.reason || '';
        let take = !!candidate;
        if (include.matches(id)) {
            take = true;
            reason ||= 'Include rule';
            if (include.names(id)) {
                namedByUser.add(id);
            }
        }
        if (take && exclude.matches(id)) {
            take = false;
            drop('exclude rule');
        }
        const custom = common.custom?.[config.ownNamespace] as RecorderCustom | undefined;
        if (custom?.enabled) {
            if (custom.mode === 'exclude') {
                if (take) {
                    drop('custom exclude');
                }
                take = false;
            } else if (custom.mode !== 'auto') {
                take = true;
                reason = 'Custom: always';
                namedByUser.add(id);
            }
        }
        if (!take) {
            continue;
        }

        const category = candidate?.category || null;
        const classified = classify(id, common, category ? config.categories[category] : undefined, custom, config);
        if (classified.note) {
            reason = reason ? `${reason}; ${classified.note}` : classified.note;
        }
        selected.set(id, {
            oid: id,
            name: displayName(id, objects, config.lang),
            room: enums.rooms.join(', ') || null,
            func: enums.funcs.join(', ') || null,
            role: role || null,
            unit: common.unit || null,
            devType: candidate?.devType || null,
            category,
            cls: classified.cls,
            type: valueTypeOf(common.type),
            states: common.states ? JSON.stringify(common.states) : null,
            reason,
        });
        if (id.startsWith('alias.')) {
            const target = faithfulAliasTarget(obj, objects);
            if (target) {
                aliasTargets.set(target, id);
            }
        }
    }

    // Many devices (Shelly) report a temperature in °C and in °F: the °F state is the same curve. It is
    // dropped before the aliases, so that a °C state replaced by its alias still covers its °F twin.
    for (const [id, dp] of selected) {
        if (!namedByUser.has(id) && celsiusTwin(id, dp, selected)) {
            selected.delete(id);
            drop('°F of a recorded °C state');
        }
    }

    // An alias without conversion and its target carry the same values. The alias is kept (it was set up
    // by the user, with name and room), the target is dropped, unless the user asked for it explicitly.
    for (const [target, alias] of aliasTargets) {
        if (selected.has(target) && !namedByUser.has(target)) {
            selected.delete(target);
            drop('covered by alias');
            const aliasDp = selected.get(alias);
            if (aliasDp) {
                aliasDp.reason += ` (alias of ${target})`;
            }
        }
    }

    return { selected, examined, dropped, durationMs: Date.now() - start };
}

/** Labels of the categories for texts in the admin */
export function categoryLabel(key: string | null, lang: ioBroker.Languages): string {
    if (!key) {
        return '';
    }
    const category = CATEGORIES.find(c => c.key === key);
    if (!category) {
        return key;
    }
    return lang === 'de' ? category.label.de : category.label.en;
}
