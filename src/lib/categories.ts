import { Types } from '@iobroker/type-detector';

export type CategoryKey =
    | 'light'
    | 'shading'
    | 'climate'
    | 'windowsDoors'
    | 'motion'
    | 'security'
    | 'sockets'
    | 'media'
    | 'weather'
    | 'energy'
    | 'navigation';

/** off: not recorded, on: every change (with the frequency filter of milestone 3), aggregated: 5 minute aggregates */
export type CategoryMode = 'off' | 'on' | 'aggregated';

/** The `native` attributes that hold the mode of each category */
export type CategoryConfigKey =
    | 'catLight'
    | 'catShading'
    | 'catClimate'
    | 'catWindows'
    | 'catMotion'
    | 'catSecurity'
    | 'catSockets'
    | 'catMedia'
    | 'catWeather'
    | 'catEnergy'
    | 'catNavigation';

export interface CategoryDefinition {
    key: CategoryKey;
    configKey: CategoryConfigKey;
    defaultMode: CategoryMode;
    label: { en: string; de: string };
    /** Device types of the type detector */
    types: Types[];
    /** Names of the detector states that are recorded; indicators, battery, RSSI etc. are not */
    states: string[];
    /** Fallback for states without a detected device: roles (exact or as prefix followed by a dot) */
    roles: string[];
}

/** States of any detected device that belong to the category "energy" */
export const ENERGY_STATES = ['ELECTRIC_POWER', 'CONSUMPTION'];

/**
 * Roles that only the instruments of a boat give (NMEA 2000, Signal K): speed through the water and over ground, course
 * over ground, depth, drift. An instance with one of them is a boat, see `isBoatValue`.
 */
export const BOAT_ROLES = [
    'value.speed.overwater',
    'value.speed.overground',
    'value.direction.overground',
    'value.direction.overwater',
    'value.depth',
    'value.drift',
    'value.nautical',
];

/** Roles that belong to the boat in an instance that is one: wind, heading, speeds, distances, position */
const BOAT_VALUE_ROLES = [
    'value.direction',
    'value.speed',
    'value.distance',
    'value.gps.latitude',
    'value.gps.longitude',
];
/** Units of the engine */
const BOAT_VALUE_UNIT = /^(rpm|1\/min|u\/min)$/i;

/**
 * Where a state belongs to: its adapter instance (`nmea.0`), for an alias its first folder (`alias.0.Boat`), as the
 * aliases of a whole house lie in one instance.
 *
 * @param id ID of a state
 */
export function boatScopeOf(id: string): string {
    const parts = id.split('.');
    return parts.slice(0, parts[0] === 'alias' && parts.length > 3 ? 3 : 2).join('.');
}

/** Is the role one that only the instruments of a boat give? */
export function isBoatRole(role: string | undefined): boolean {
    return !!role && BOAT_ROLES.some(r => roleMatches(role, r));
}

/**
 * A value of a boat in an instance that is one (see `BOAT_ROLES`): the wind (`value.speed.wind`, `value.direction.wind`:
 * the same roles as of the weather, so only here), heading and course, speeds, distances (log, to the waypoint), the
 * position and the speed of the engine. Elsewhere these roles are no boat: the position of a phone, the direction of
 * a motor.
 *
 * @param role the role
 * @param unit the unit
 * @param type `common.type`
 */
export function isBoatValue(role: string | undefined, unit: string | undefined, type: string | undefined): boolean {
    if (type !== 'number') {
        return false;
    }
    if (role && (isBoatRole(role) || BOAT_VALUE_ROLES.some(r => roleMatches(role, r)))) {
        return true;
    }
    return BOAT_VALUE_UNIT.test((unit || '').trim());
}

export const CATEGORIES: CategoryDefinition[] = [
    {
        key: 'light',
        configKey: 'catLight',
        defaultMode: 'on',
        label: { en: 'Light', de: 'Licht' },
        types: [
            Types.light,
            Types.dimmer,
            Types.ct,
            Types.rgb,
            Types.rgbSingle,
            Types.rgbwSingle,
            Types.hue,
            Types.cie,
        ],
        states: [
            'SET',
            'ACTUAL',
            'ON',
            'ON_SET',
            'ON_ACTUAL',
            'DIMMER',
            'BRIGHTNESS',
            'TEMPERATURE',
            'RGB',
            'RGBW',
            'HUE',
            'SATURATION',
            'CIE',
            'RED',
            'GREEN',
            'BLUE',
            'WHITE',
        ],
        roles: ['switch.light', 'level.dimmer'],
    },
    {
        key: 'shading',
        configKey: 'catShading',
        defaultMode: 'on',
        label: { en: 'Shading', de: 'Beschattung' },
        types: [Types.blind, Types.blindButtons],
        states: ['SET', 'ACTUAL', 'TILT_SET', 'TILT_ACTUAL'],
        roles: ['level.blind', 'value.blind', 'level.curtain'],
    },
    {
        key: 'climate',
        configKey: 'catClimate',
        defaultMode: 'on',
        label: { en: 'Heating and climate', de: 'Heizung und Klima' },
        types: [Types.thermostat, Types.airCondition, Types.temperature, Types.humidity, Types.illuminance],
        states: [
            'SET',
            'SET_HEATING',
            'SET_COOLING',
            'ACTUAL',
            'SECOND',
            'HUMIDITY',
            'BOOST',
            'POWER',
            'PARTY',
            'MODE',
            'VALVE',
            'WORKING_MODE',
            'WINDOW',
            'SPEED',
        ],
        roles: ['value.temperature', 'level.temperature', 'value.humidity', 'value.brightness'],
    },
    {
        key: 'windowsDoors',
        configKey: 'catWindows',
        defaultMode: 'on',
        label: { en: 'Windows and doors', de: 'Fenster und Türen' },
        types: [Types.window, Types.windowTilt, Types.door, Types.gate],
        states: ['ACTUAL', 'SET'],
        roles: ['sensor.window', 'sensor.door', 'value.window'],
    },
    {
        key: 'motion',
        configKey: 'catMotion',
        // privacy: motion and presence data show when somebody is at home
        defaultMode: 'off',
        label: { en: 'Motion and presence', de: 'Bewegung und Präsenz' },
        types: [Types.motion, Types.presence],
        states: ['ACTUAL'],
        roles: ['sensor.motion', 'sensor.presence', 'state.presence'],
    },
    {
        key: 'security',
        configKey: 'catSecurity',
        defaultMode: 'on',
        label: { en: 'Security', de: 'Sicherheit' },
        types: [Types.lock, Types.fireAlarm, Types.floodAlarm, Types.coAlarm],
        states: ['SET', 'ACTUAL', 'DOOR_STATE', 'CO', 'SEVERITY'],
        roles: ['switch.lock', 'sensor.alarm.fire', 'sensor.alarm.flood', 'sensor.alarm.secure'],
    },
    {
        key: 'sockets',
        configKey: 'catSockets',
        defaultMode: 'on',
        label: { en: 'Switches and sockets', de: 'Schalter und Steckdosen' },
        types: [Types.socket],
        states: ['SET', 'ACTUAL'],
        roles: [],
    },
    {
        key: 'media',
        configKey: 'catMedia',
        defaultMode: 'on',
        label: { en: 'Media', de: 'Medien' },
        types: [Types.media, Types.tv],
        // only on/off and the source, not titles, volume or covers
        states: ['STATE', 'POWER', 'INPUT', 'APP'],
        roles: [],
    },
    {
        key: 'weather',
        configKey: 'catWeather',
        defaultMode: 'on',
        label: { en: 'Weather', de: 'Wetter' },
        types: [Types.weatherCurrent, Types.weatherForecast],
        // current values only, no forecasts for the next days
        states: ['ACTUAL', 'TEMP', 'HUMIDITY', 'PRESSURE', 'WIND_SPEED', 'WIND_GUST', 'UV', 'PRECIPITATION_CHANCE'],
        roles: [],
    },
    {
        key: 'energy',
        configKey: 'catEnergy',
        defaultMode: 'aggregated',
        label: { en: 'Energy', de: 'Energie' },
        types: [Types.electricity],
        states: ENERGY_STATES,
        roles: ['value.power', 'value.energy'],
    },
    {
        key: 'navigation',
        configKey: 'catNavigation',
        defaultMode: 'on',
        label: { en: 'Boat and navigation', de: 'Boot und Navigation' },
        // no device type of the detector; the other values of a boat by `isBoatValue`
        types: [],
        states: [],
        roles: BOAT_ROLES,
    },
];

const BY_KEY = new Map(CATEGORIES.map(c => [c.key, c]));
const BY_TYPE = new Map<string, CategoryDefinition>();
for (const category of CATEGORIES) {
    for (const type of category.types) {
        BY_TYPE.set(type, category);
    }
}

export function categoryByKey(key: CategoryKey): CategoryDefinition | undefined {
    return BY_KEY.get(key);
}

export function categoryOfType(type: Types | string): CategoryDefinition | undefined {
    return BY_TYPE.get(type);
}

function roleMatches(role: string, pattern: string): boolean {
    return role === pattern || role.startsWith(`${pattern}.`);
}

/** Category of a state by its role alone (fallback level of the selection) */
export function categoryOfRole(role: string | undefined): CategoryDefinition | undefined {
    if (!role) {
        return undefined;
    }
    return CATEGORIES.find(c => c.roles.some(r => roleMatches(role, r)));
}

/** Roles that are never recorded automatically: technical information, buttons, texts */
const NEGATIVE_ROLES = ['info', 'indicator.connected', 'indicator.reachable', 'text', 'json', 'url'];

export function isNegativeRole(role: string | undefined): boolean {
    if (!role) {
        return false;
    }
    if (role === 'button' || role.startsWith('button')) {
        return true;
    }
    return NEGATIVE_ROLES.some(r => roleMatches(role, r));
}

/** Switches of an adapter for itself that look like the switch of a device */
const ADAPTER_SETTINGS = [
    // starts and stops a script
    /^javascript\.\d+\.scriptEnabled\./,
    // whether alexa2 asks for the values of a smart home device
    /^alexa2\.\d+\.Smart-Home-Devices\..+\.#includeInAllQuery$/,
];

/** A setting of an adapter: says nothing about the house and is no state of the device it lies in */
export function isAdapterSetting(id: string): boolean {
    return ADAPTER_SETTINGS.some(r => r.test(id));
}

/** `value.temperature.min.forecast.0` */
const FORECAST_ROLE = /\.forecast(\.|$)/;
/** `ForecastDaily.Day_1`, `forecast.day0`, `forecastPeriod.0p` */
const FORECAST_FOLDER = /^forecast/i;
/** `forecast.current`, `ForecastHourly.Current`: the weather of now */
const CURRENT_FOLDER = /^current/i;
/** `hourly.00`, `Daily.Day1`, `day_night.00`: a folder per period, each with a number */
const PERIODS_FOLDER = /^(minutely|hourly|daily|day_?night)$/i;
const NUMBERED_FOLDER = /^\D*\d+$/;

/**
 * A weather forecast: by its role, or by the folders of the weather adapters, as many of them give the values of
 * a forecast the role of a current value (`value.humidity`).
 *
 * @param id ID of a state with a weather or climate value
 * @param role its role
 */
export function isForecast(id: string, role: string | undefined): boolean {
    if (role && FORECAST_ROLE.test(role)) {
        return true;
    }
    const parts = id.split('.');
    // the folders: neither the adapter with its instance nor the name of the state
    for (let i = 2; i < parts.length - 1; i++) {
        if (FORECAST_FOLDER.test(parts[i])) {
            return !CURRENT_FOLDER.test(parts[i + 1]);
        }
        if (PERIODS_FOLDER.test(parts[i]) && i + 1 < parts.length - 1 && NUMBERED_FOLDER.test(parts[i + 1])) {
            return true;
        }
    }
    return false;
}

/** Reads the modes of all categories from the instance configuration */
export function categoryModes(config: Partial<Record<CategoryConfigKey, unknown>>): Record<CategoryKey, CategoryMode> {
    const modes = {} as Record<CategoryKey, CategoryMode>;
    for (const category of CATEGORIES) {
        const value = config[category.configKey];
        modes[category.key] =
            value === 'off' || value === 'on' || value === 'aggregated' ? value : category.defaultMode;
    }
    return modes;
}
