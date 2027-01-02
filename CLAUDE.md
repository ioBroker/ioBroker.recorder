# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`iobroker.recorder` records all relevant states of an ioBroker installation for a limited period
(1 to 90 days) without per-state configuration, modelled on the recorder of Home Assistant. On top
of the recording it will offer three features: "walk into the past" (state of the house at any
time, replay), presence simulation and anomaly detection.

The implementation plan (German) is the Claude Doc "ioBroker.recorder: Umsetzungsplan"
(https://claude.ai/artifact/1gpUdWWmBnJrsDi7DwSGVu). It defines six milestones:

| Milestone | Content | Status |
| --- | --- | --- |
| M1 | scaffold, SQLite storage, batched writing, keyframes, retention | done |
| M2 | selection engine (type detector, enums, roles, include/exclude, custom exclusions) | done |
| M3 | frequency filter, classification by rate, 5 min aggregation, `getHistory` | done (7 day acceptance run open; echarts lists the states via `getEnabledDPs` since 2ece83f, admin not yet) |
| M4 | walk into the past: `getSnapshot`, `getEvents`, replay, admin tab (React) | done |
| M5 | presence simulation | done |
| M6 | anomaly detection | done (acceptance over weeks of normal operation open) |

TypeScript 6 (CommonJS output) according to `../REFACTORING.md`. Sources in `src/`, the runnable
code is the compiled `build/` (`package.json` `main` is `build/main.js`). `build/` is gitignored.

## Commands

```bash
npm run build                             # backend (tsc -> build/) and the admin tab (tasks.ts)
npm run build-backend                     # tsc -p tsconfig.build.json  -> build/
npm run build-tab                         # tsx tasks.ts: src-tab (vite) -> admin/tab.html + admin/assets/
npm run check-tab                         # type check of src-tab
npm run lint-tab                          # eslint of src-tab (own config, reactConfig)
npm run check                             # type check only
npm run lint                              # eslint (@iobroker/eslint-config)
npx eslint -c eslint.config.mjs --fix src # autofix + prettier formatting

npm run test:package                      # package.json / io-package.json / admin JSON
npm run test:unit                         # mocha test/unit - runs against build/, build first
npm run test:integration                  # real js-controller + adapter; aborts if a js-controller is running
npm run bench -- --rate 10000 --seconds 60 --dps 2000   # load test of the storage layer (build first)
npm run translate                         # admin/i18n from en.json
```

There is deliberately **no `prepare` script**; `common.nogit` is `true`. The settings are pure
JsonConfig; only the tab "Recorder" (time machine) is React (`src-tab/`, own `package.json` and
`node_modules`). `tasks.ts` (tsx, `@iobroker/build-tools`) installs src-tab if needed, builds it with
vite and copies `src-tab/build/*` into `admin/`. `admin/tab.html` and `admin/assets/` are
gitignored, so `npm run build` must run before `npm pack`.

## Architecture

| Path | Content |
| --- | --- |
| `src/main.ts` | `RecorderAdapter`: object cache, selection runs, subscriptions, value cache, buffer, timers, `onMessage` |
| `src/lib/selection.ts` | `computeSelection()` (pure, the four levels) and `DeviceDetection` (cached type detector) |
| `src/lib/categories.ts` | the 11 categories: detector types, recorded state names, fallback roles, negative roles; the boat (`BOAT_ROLES`, `isBoatValue`, `boatScopeOf`) |
| `src/lib/circular.ts` | directions and longitudes: `circleOf(role, unit)`, `normalize`, `shortDelta`, `circularRange`, `unwrapEntries` for `getHistory` |
| `src/lib/aggregator.ts` | 5 minute aggregates (min, max, mean of samples, last) for class "aggregated" |
| `src/lib/preview.ts` | size estimate (recording, hourly and daily statistics) and the HTML table of the admin tab "Preview" |
| `src/lib/filter.ts` | frequency filter: `filterRuleFor` (defaults per role, role rules), `ChangeFilter`, `RateMeter`, `nextRate` |
| `src/lib/walk.ts` | walk into the past: `readSnapshot`, `readChanges` (replay), `readEventList` (journal), `readTimeline` |
| `src/lib/walk-types.ts` | request and answer types of `getSnapshot` / `getEvents` / `getTimeline`, also imported by the tab |
| `src/lib/simulation.ts` | presence simulation, pure: `isSimulatable`, `collectActions`, noon-to-noon days, `pickSourceDay`, `planDay`, `sunsetOf` |
| `src/lib/stats.ts` | `HourStats` (statistics of the running hour per dp), `ProfileBuilder` (profiles and baselines row by row, Welford), `hourOfWeek` (local, Monday 0) |
| `src/lib/days.ts` | daily statistics for years: `condenseDays` (hours of a day into `stat_day`), `trimHours`, `dayKey` (20270102) |
| `src/lib/data-types.ts` | request and answer types of `getDatapoints`, `getRawEntries` and `getDailyValues`, also imported by the tab |
| `src/lib/raw.ts` | data browser: `listDatapoints`, `readRawEntries` (pages over week files and unwritten data) |
| `src/lib/day-query.ts` | `readDailyValues`: days of one datapoint, rise of a counter (`riseOf`), kind of the values |
| `src/lib/compare.ts` | comparison of periods, pure, no modules of Node.js: runs in the tab, tested against `build/` |
| `src/lib/backfill.ts` | statistics of the past from the recording: `backfillRange`, `backfillStatistics` |
| `src/lib/anomaly.ts` | anomaly rules, pure: `poolProfile`, `unusualValue`, `rareActivity`, `silentLimit`, `longLimit`, `isRacing`, `AnomalyTracker` (quiet time, ack) |
| `src/lib/detector.ts` | `AnomalyDetector` behind `DetectorHost`: hourly rows, `prepare` (backfill), daily rebuild, minute check, texts en/de, `renderInfo` |
| `src/lib/simulator.ts` | `PresenceSimulation` (timers, switching, stop) behind `SimulationHost`, `planSimulatedDay`, `renderPlan` |
| `src/lib/powerprint.ts` | reads the devices and runs of ioBroker.powerprint |
| `src/lib/run-types.ts` | request and answer types of `getRuns` / `getRunDevices`, also imported by the tab |
| `src/lib/run-tracker.ts` | `RunTracker`, pure: finds the runs of one device in its values (threshold, pause, counter, costs, midnight) |
| `src/lib/run-devices.ts` | `buildRunDevices`, pure: which datapoints make a device, exceptions, producers |
| `src/lib/run-store.ts` | `RunStore`: `runs.sqlite` (devices with their tracker state, runs) |
| `src/lib/run-service.ts` | `RunService` behind `RunHost`: replay of the recording, live values, gaps, prices |
| `src/lib/run-query.ts` | `queryRuns`: filters, groups and sums |
| `src-tab/` | admin tab "Recorder" (React 19, MUI, gui-components, vite): `TimeMachine`, `Timeline`, `RoomTiles`, `Journal`; `Runs`; `Comparison`, `CompareChart`; `DataBrowser`, `ExportDialog` |
| `tasks.ts` | build of the tab into `admin/` |
| `src/lib/redundancy.ts` | redundant pair: types of `adapter.redundancy`, `getPair`, `claimDataDir` |
| `src/lib/record-store.ts` | redundant pair: `RecorderStore`, reads and writes the recording for the other host |
| `src/lib/help.ts` | `HELP` (answer of `help`, for AI agents) and `COMMANDS` (all commands of `onMessage`) |
| `src/lib/history.ts` | `getHistory`: options parsed like sql (`parseHistoryRequest`), reading with border values (`readHistory`) |
| `src/lib/storage.ts` | `Storage`: meta.sqlite + one file per week, upsert of datapoints, sources, batch write, retention |
| `src/lib/schema.ts` | SQL schemas, versioned with `PRAGMA user_version` |
| `src/lib/sqlite.ts` | driver abstraction over `node:sqlite` (suppresses its ExperimentalWarning) |
| `src/lib/week.ts` | ISO weeks in UTC, week file names |
| `src/lib/values.ts` | encoding of state values into `val` (REAL) / `sval` (TEXT) |
| `src/lib/source.ts` | classification of `state.from` into user / script / adapter / system |
| `src/lib/types.ts` | shared types and enums |
| `src/lib/adapter-config.d.ts` | `ioBroker.AdapterConfig`, keep in sync with `native` and `admin/jsonConfig.json` |

### Storage

- Data directory: `utils.getAbsoluteInstanceDataDir(this)` = `iobroker-data/recorder.0/`.
- `meta.sqlite`: tables `dp` (master data; `dp.id` is the key used everywhere), `src` (deduplicated
  `from`/`user`/`comment`; `comment` is `state.c` of sources of kind script only, `sourceComment`: javascript
  writes the script there; schema v6), `stat_day` (schema v7), `rate` (measured changes per minute, high-frequency flag; schema v2), `stat_hour`,
  `profile`, `baseline`, `anomaly` (M6, schema v3 to v5). Schema changes are migrations in `schema.ts` (`META_MIGRATIONS`), one per
  version in `PRAGMA user_version`; SQL, or a function where SQL is not enough (v6: ADD COLUMN only if missing).
- `ev-YYYY-Www.sqlite`: `ev` (events), `keyframe`, `agg5` (M3). Weeks are **UTC** (Monday 00:00 UTC),
  so the file of a timestamp does not depend on time zone or DST.
- `dp.type` (boolean/number/string/json) is an addition to the schema of the plan: it is needed to
  decode `val` back into a boolean.
- All files: WAL, `synchronous = NORMAL`, `wal_autocheckpoint = 256`, `journal_size_limit = 1 MB`
  (otherwise the WAL stays at 4 MB per open file and distorts `info.dbSize`). All calls are
  synchronous (node:sqlite), so `onUnload` can flush before calling the callback.
- Master data changes for a whole selection run in one transaction (`Storage.batchMeta`).

### Selection

`computeSelection()` evaluates four levels; a later one overrides an earlier one:

1. **Type detector** (`@iobroker/type-detector`): every channel, every device with direct states and
   every stand-alone state with a meaningful role is examined. Only the state names listed per
   category in `categories.ts` are taken (no indicators, battery, RSSI, buttons). `ELECTRIC_POWER`
   and `CONSUMPTION` of any device go to the category "energy".
2. **Enums**: with `requireEnum` only states that are in a room or function themselves or by their
   channel or device. Room and function names are always stored in `dp.room` / `dp.func`.
3. **Roles**: fallback roles per category for states without a detected device; the negative roles
   (`info.*`, `indicator.connected/reachable`, `button*`, `text`, `json`, `url`) drop any candidate.
   Then the category modes (`catLight` ... `catEnergy`: off / on / aggregated) apply.
4. **Manual**: include patterns, exclude patterns (wins over include), then
   `common.custom[recorder.0]` with `mode: 'always' | 'exclude' | 'auto'` (wins over everything;
   `auto` leaves the selection alone and only sets `filter`). The plan said `enabled = false`, but
   the admin deletes the custom settings when they are disabled.

`dp.name` is `displayName()`: the own name, but if it is only the last part of the ID ("SET",
"ACTUAL", "temperatureC"), the name of the channel or device goes in front ("Licht SET",
"Waschmaschine temperatureC"); a parent name that only contains its own ID part ("Channel Relay0")
is skipped. Room and function names are deduplicated (two enums with the same name).

`system.*` and the own namespace are never selected automatically. An alias and its target carry
the same values: the alias is kept, the target dropped (unless named by the user, see below). This holds only
for an alias that passes the value on unchanged (`faithfulAliasTarget()`): js-controller changes it
by a read function (`common.alias.read`, e.g. `-val` or `val[2]`), by converting it to the type of
the alias (boolean, number, string), and by scaling it between % and min/max (one of the two has
the unit %, the other min and max; 0..100 is left as it is). Such an alias is a different curve, so
both are recorded. Several aliases with read functions often point to one state (one per phase of
an array of powers).

A temperature in °F (`unit` `°F`/`℉`) is dropped if a selected sibling whose last ID part has C
instead of F at one position is in °C (`temperatureF`/`temperatureC`, `temperature100F`/`temperature100C`
of Shelly, `temp_f`/`temp_c`), unless named by the user. This runs before the alias step, so a °C
state replaced by its alias still covers its °F twin.

Settings of adapters (`isAdapterSetting`: `javascript.N.scriptEnabled.*`, `alexa2.N.Smart-Home-Devices.*.#includeInAllQuery`)
are hidden from the type detector, not only dropped afterwards: it took `#includeInAllQuery` for the switch of the
device and missed `powerState`.

**Boat** (category `navigation`, default on): `boatScopes()` collects the instances (for `alias.N` the first folder,
`boatScopeOf`) with a state of a role in `BOAT_ROLES` (speed through the water and over ground, course over ground,
depth, drift, `value.nautical*`), which are also the fallback roles of the category. In such a scope a number without
a detected device and without a category by its role is taken by `isBoatValue`: `value.direction*` (wind, heading,
autopilot), `value.speed*` (wind), `value.distance*`, `value.gps.latitude/longitude`, unit rpm. Only there: the same roles
are the weather, a phone or a motor elsewhere. The type detector finds `location` in nmea channels, but no category has
that type, so the fallback decides. Checked against the objects of a real boat: 43 states of nmea, nothing of alias,
shelly or serial-gps.

**Circles** (`circular.ts`): `circleOf` is `DEGREES` for `value.direction*` / `value.nautical*` with unit ° (a
`value.direction` without unit is a motor: up, down, stop) and `LONGITUDE` for `value.gps.longitude`. `Aggregator` and
`HourStats` get `setCircle` from `applySelection` (kept by `HourStats.remove`, cleared on removal) and sum the unwrapped
values, every step the short way round; rows are normalized, `min > max` means the arc over the low end, a whole turn
gives `low ... low + period`. `DayBuilder` takes the circular mean of the hours and no min/max (arcs do not add up);
`condenseDays`, `DayReader` and the backfill get the circles from `storage.listDps()` (`circlesOf`), the backfill does not
combine the extremes of `agg5` for them. `getHistory` unwraps the entries for `CIRCULAR_METHODS` and normalizes the
result in the `sendTo` of `circularSender` (an `Object.create(this)` for `sendResponse`). `filterRuleFor` adds
`circle` and uses `DIRECTION_RULE` (1°, absolute) for directions; `isSignificant` measures the short way.

Weather forecasts (`isForecast`, only candidates of the categories weather and climate) are dropped by the role
(`.forecast.N`) or by the folders: `forecast*` unless `current*` follows (`forecast.current`, `ForecastHourly.Current`
are the weather of now), and `hourly` / `daily` / `minutely` / `day_night` followed by a numbered folder. The role is not
enough: hours of a forecast often have the roles of current values. Forecasts of energy (PV) are kept.

Named by the user (`namedByUser`, both duplicate rules): custom `always` or an include pattern without
wildcard (`PatternList.names`). A match of a wildcard pattern is no such choice.

The type detector is the expensive part (~1 s for 40,000 states on a desktop CPU). `DeviceDetection`
keeps its results per examined object; `onObjectChange` invalidates the object, its channel, its
device and, for channels/devices, their direct children. The first full run yields to the event
loop every 200 detections. **The detector caches results per instance: always use a new
`ChannelDetector` per run.** Object changes are collected for 30 s (`RESELECT_DELAY`).

### Messages (`sendTo`)

| Command | Message | Answer |
| --- | --- | --- |
| `help` | - | `{ help: text }` for an AI agent (`src/lib/help.ts`; `COMMANDS` must match the `case`s, a unit test checks it) |
| `getSelection` | - | `[{ id, name, room, func, category, devType, cls, reason }]` |
| `previewSelection` | (unsaved) native config | `{ text: html, count, mbPerMonth }` for `textSendTo` with `container: html` |
| `recalculate` | - | `{ result }` after a selection run |
| `getHistory` | `{ id, options }` as for history/sql/influxdb | `{ result, step, sessionId }` via `sendResponse` |
| `features` | - | `{ supportedFeatures: [] }` (no update/delete/storeState) |
| `getEnabledDPs` | - | `{ [id]: { enabled, category, cls, reason } }` of the recorded states |
| `enableHistory` / `disableHistory` | `{ id, options? }` | sets `common.custom[recorder.0].mode` to `always` / `exclude` |
| `getHighFrequency` | - | `{ text: html }` for the admin tab "High frequency" |
| `getSnapshot` | `{ ts?, room?, category?, ids? }` | `{ ts, keyframe, states: [{ id, name, room, category, val, text, lc, from, user, c, src }], ms }` |
| `getEvents` | `{ start?, end?, room?, category?, ids?, src?, limit?, newest? }` | `{ events: [{ ts, id, name, room, val, text, ack, from, user, c, src }], more, ms }` |
| `getTimeline` | `{ start?, end?, buckets?, room?, category?, ids?, src? }` | `{ start, end, step, counts, first, ms }` |
| `getDatapoints` | - | `{ success, result: [{ id, type, name, room, func, category, role, unit, active, values, daily }] }` |
| `getRawEntries` | `{ id, start?, end?, limit?, offset?, sort?, noTotal? }` as for history/sql/influxdb | `{ id, name, type, unit, total, intervals, limit, offset, sort, result: [{ ts, val, text, ack, from, user, c, src }] }` |
| `getDailyValues` | `{ id, start?, end? }` (days) | `{ id, name, room, category, unit, type, kind, first, last, days: [{ day, min, max, avg, last, use, gap, on, changes, hours }], ms }` |
| `getRuns` | `{ start?, end?, room?, func?, category?, device?, groupBy?, limit? }` | `{ start, end, runs, groups?, total, more, currency, ms }` |
| `getRunDevices` | - | `{ devices: [{ device, name, room, func, category, kind, measured, active, running }], first, busy, price, currency }` |
| `rebuildRuns` | - | `{ result: 'started' }`, computes the recorded period anew in the background |
| `getAnomalies` | `{ start?, end?, open?, limit? }` (default: 7 days) | `{ anomalies: [{ id, ts, endTs, ackTs, rule, oid, name, room, val, text }] }` |
| `getProfile` | `{ id }` | `{ id, name, learned, baseline, profile: [{ how, n, mean, sd, min, max, pActive, avgChanges }] }` |
| `ackAnomaly` | `{ id? }` (none: all) | `{ count }` |
| `getAnomalyInfo` | - | `{ text: html }` for the settings tab "Anomalies" |
| `getSimulationPlan` | (unsaved) `simWeeks`, `simJitter`, `simSunset`, `simMedia`, `simScripts` | `{ text: html, start, source, actions: [{ ts, sourceTs, id, name, room, val, kind }] }` |

`getHistory` follows history, sql and influxdb and uses `@iobroker/aggregate` (`sendResponse`) for
the aggregation, so all methods (`none`, `onchange`, `minmax`, `average`, `total`, `percentile`,
`integral`, `intervalBorders` ...) behave the same. Specifics:

- The value before `start` is the last event or, if later, the hourly keyframe: a value that did
  not change for weeks is found in the week file of `start`. The value after `end` is the next event.
  If nothing is known before `start` (the recording started within the range), the first keyframe
  in the range before the first change counts: it holds the values at the start of the recording.
- The buffer and the running 5 minute intervals are included (nothing waits for the flush).
- Class "aggregated" has no single values: each 5 minute interval gives one entry in its middle
  (`min`/`max` for those methods, both for `minmax`, the mean otherwise). Intervals exist only
  where samples came in, so the value before `start` is the keyframe if it is newer than the last
  interval: a value that seldom changes (a forecast) would otherwise give an empty answer.
- Strings and JSON fall back from a numeric method to `onchange`; booleans are 0/1 for the
  aggregation and `true`/`false` for `none`/`onchange`.
- `from: true` also returns `user`; `comment: true` returns `c` (the script, as history does); `q` is not stored.
- A request for the target of a recorded alias is answered from the alias, if the alias passes the
  value on unchanged (see above); otherwise the answer would carry converted values.

`common.getHistory: true` in `io-package.json` is required: admin (chart in the object dialog,
"default history" in the system settings) and the echarts editor list only instances with this
flag. Admin lists only states with an entry in `common.custom[recorder.0]`, so automatically
selected states are not shown there (charts that name `recorder.0` explicitly work). The echarts
editor asks every running history instance for `getEnabledDPs` (echarts newer than 6.3.0) and shows
them all; `{ enabled: true }` without `mode` written by its "add state" dialog means "always".

### Walk into the past

- **Snapshot at T**: the newest keyframe at or before T (week files newest first), then the events in
  (keyframe, T] on top, then for class "aggregated" the `last` of the newest 5 minute interval that
  ended in (keyframe, T]. The buffer and the running intervals count as well. `lc` is the time of the
  event, `null` for a value from the keyframe. Measured: 15 ms median, 29 ms max for 1,000 datapoints
  with 10,000 changes after the keyframe (target < 100 ms).
- **Filters**: `room` / `category` / `ids` select datapoints (`dp.room` may hold several rooms
  separated by commas), `src` (`user` / `script` / `adapter` / `system`) selects sources. Lists are
  inlined into the SQL as integers.
- **Replay** (`replay.active` / `replay.time` / `replay.speed`, only commands with `ack: false`): a jump
  writes the snapshot into the mirrors; playing advances `speed` seconds per real second and writes
  only the changes (`readChanges`); it stops at the present. The mirrors
  `mirror.<oid, . and forbidden chars as _>` exist only with `mirrorStates`; `syncMirrors` creates
  and deletes them after every selection run.
- **Tab**: one snapshot per jump (debounced to 150 ms while dragging, stale answers are dropped), the
  journal of 6 h before the cursor, playback fetches only the changes since the last step and loads
  a full snapshot every 20 steps (5 minute values) or when there were too many changes. The status
  line shows the time of a jump until the commit (`useLayoutEffect`, not the next frame: browsers
  throttle frames of background windows). Measured on vitanova (1,202 states, 233 kB snapshot):
  86-165 ms, of which ~100 ms are the round trip through admin.
- **Rendering**: the tiles and the journal are plain elements with class names and one `sx` per
  list (`GRID_SX`, `LIST_SX`), `title` instead of MUI tooltips, `React.memo` for tiles and journal
  (a tile renders again only if its room or its highlighted IDs change). Formatters and the collator
  are cached `Intl` objects in `format.ts`: `toLocaleString` / `localeCompare` per row cost
  ~200 ms per render. Keep it that way when adding rows.

### Runs

When which device ran, for how long and what it needed (`runs`, on by default). Shown by the page "Runs" of the
tab (`Runs.tsx`), answered by `getRuns`.

- **Devices** (`buildRunDevices`, after every selection run): the recorded datapoints of one channel with a room or a
  function. Kind `power` runs above a threshold (`runPower`, `runPause`, `runMin`); kind `switch` (lights,
  windows, security, no measurement) while on or open. Producers are excluded by name, and at the first negative power
  (`markProducer`) unless named in `runDevices`. The channels of one HomeMatic device are joined only if there is
  one switch channel and one measuring channel.
- **One `RunTracker` for past and present**: `RunService.sync` replays the recording from where a device stopped, then
  the live values go on (`onValue`, called for every value before the frequency filter). Its state is JSON in
  `dev.state`, saved every 5 minutes, so a restart continues a run. A time without keyframes is a gap: it ends
  a run by power, not a light that is still on afterwards.
- **Approximate**: the power is class "aggregated", so the past has only 5 minute means, and those are not weighted by
  time: a boiler that heats in bursts got 27 % too much in a real installation. Runs from the recording have `approx`, and for
  them the counter wins over the power within a factor of 4 (live: 2). `rebuildRuns` therefore makes exact runs
  approximate; the button says so.
- **Default pause 15 minutes**: with 5 or 10 minutes a washing machine left a second run of 1 Wh at the end (measured).
- **Costs** use the price at the time (`runPriceId` from the recording for the past); runs without a cost are filled
  when a fixed price is set. Runs of kind `power` without a sample for 6 h (`STALE`) end at the last sample.
- **powerprint** (`runPowerprint`, on by default; `powerprint.ts`, `importDevices`): its confirmed devices and their runs are
  read with `getOverview` and `getRuns` every 10 minutes and when a device is switched. Kind `estimated`, no tracker,
  also without a room or a function. The user corrects runs there, so everything it still knows is replaced. It
  forgets runs by their **end**, so the cut is the end of its oldest run, never a start. Its states are no devices of
  their own then, and `rebuildRuns` keeps the imported runs. Runs without a device are not imported.
- **Donut** (`Donut.tsx`): not for days, they are no parts of a whole. At most 5 names and "Other"; the order of the
  colors is validated for neighbors only, so do not reorder or extend it.
- **Split**: a run of more than 23 h is cut at local midnight (`continued`, does not count as a run of its own).
- **Period**: a run belongs to the period, and the day, in which it started. Sums count all runs, `limit` only the list.
- `runs.sqlite` is a file of its own: `meta.sqlite` keeps its schema and older versions can still open it. The retention
  does not touch it.

### Comparison

A week, a month or a year of one datapoint next to another one (page `Comparison.tsx`), from `stat_day`.

- **Days** are texts of the local calendar of the host ("2026-12-25"), in the answers and in `compare.ts`: the time zone of
  the browser does not matter. Only days that are over. A day that is not condensed yet (until 03:30, after an update) is
  computed from `stat_hour` with the same `DayBuilder`.
- **Reading**: `stat_day` is clustered by day, so `DayReader` seeks `(day, dp)` per day; a range with `dp = ?` would
  read the rows of all datapoints. The tab asks once for everything from the year before to the end of the period.
- **Rise** (`riseOf`): last value minus the one of the last day with data (`gap`: after days without). A minimum
  below half of the value before means a new start, but only if the day also ends lower: many devices report 0 for a
  moment after a restart. If the reading starts anew on most days (`daily`, "energy today"), it counts from 0. That
  can be before the end of the day (seen: 21:50 every evening): then the highest value counts, not the last one.
- **Kind** (`kindOf`): boolean and the categories light, windowsDoors, motion, security: `duration`. Role of a counter that falls on
  at most 10 % of the days, or by at most 10 % of what it rises: `counter`. With only the unit of a counter both must hold, and the
  role must not be `fill` or `battery` (a tank). Else `level`.
- **Difference** only from pairs of days that both periods have (`Comparison.both`); a rise over several days has no
  partner. In the year view, a month of which one year has only a part counts only the common days (`partial`).

### Data browser

Page `DataBrowser.tsx`, messages as in history, sql and influxdb, but read only. `readRawEntries` counts per week file and
reads only the files of the page. Unwritten data (buffer, running interval) is merged into its week. Entries with the
same time keep their order (`ts`, kind, `rowid`): `ExportDialog` reads on at the time of the last entry with the
number of entries it already has of this time as `offset`, so a long export needs no large offsets.

### Presence simulation

- **Switchable** (`isSimulatable`, checked again before every switching): `common.write !== false`;
  never if role or device type match lock, door, gate, garage, valve, heat, thermostat, temperature,
  alarm, siren, socket, outlet or pump. Light: boolean or `level` / `level.dimmer` /
  `level.brightness`; shading: number with `level` / `level.blind` / `level.curtain` / `level.tilt`;
  media (only with `simMedia`): boolean `switch` / `switch.power`. No setting widens this.
- **Actions** (`collectActions`): commands (`ack: false`) of kind user, of kind script only with
  `simScripts`; changes with `ack: true` of kind user or of kind adapter without a command on that
  datapoint within 2 minutes (a switch on the wall). Commands of other adapters, the simulation
  itself included (`from` = this instance, kind adapter), are no actions, and their echoes neither.
  Actions of one datapoint within 1 minute are merged (last value).
- **Days** run from local noon to noon. A day counts as at home with at least 3 actions. Source: at
  random one of the same weekdays 1..`simWeeks` back at home, else any earlier day at home.
- **Plan** (`planDay`): same local time of day, the first calendar day (afternoon, evening) also by
  sunset(target) - sunset(source), one random offset of ±`simJitter` per group (gap < 2 min), a
  datapoint keeps its order (1 min apart), clamped into the day. Sunset by the suncalc formulas,
  coordinates from `system.config`.
- **Runtime**: `start` plans the current day from now on (no catching up); one timer to the next
  action, at most 1 h; an action more than 5 min overdue (suspended system) is skipped; an action is
  skipped if the state has that value already. At noon the next day is planned and the lights it
  switched on are switched off if they were off at the start of the new source day. `stop` clears
  the timer synchronously first, then switches off the lights and media it switched on.
  Commands are `ack: false` with `c: 'presence simulation'`.
- **Trigger**: `simTrigger` (subscribed, also kept subscribed when the selection drops it); away =
  truthy XOR `simTriggerInvert`; only changes count. `simulation.enabled` (`ack: false`) switches by
  hand. Unload only clears the timer: after a restart it resumes (without trigger: if
  `simulation.enabled` was true; with trigger: if the trigger says away) and takes the lights it
  switched on from the recording (last command within 2 days from this instance). If it ran but
  the trigger now says home, or the simulation is disabled in the settings, those lights are
  switched off (`finishAfterRestart`).
- `simDryRun` only logs. The plan of the plan preview is the running plan if the settings are the
  same, otherwise a new one (random choices differ).

### Anomaly detection

- **Statistics** (`HourStats`, always, also with `anomalies` off): per dp and hour the time-weighted
  mean, min, max, last, seconds active (`isActive`: truthy number), changes, updates (every
  `onStateChange`, also unchanged values) and the longest gap between updates. Closed at every full
  hour into `stat_hour` (kept `PROFILE_WEEKS` = 8 weeks, whole days). A restart loses the running hour.
- **Daily statistics** (`stat_day`, schema v7, `days.ts`): one row per dp and local day (`day` = 20270102, one year
  before is 10000 less), kept `DAY_STATISTICS_YEARS` = 10 years, for the page "Comparison".
  `condense` runs after every rebuild: `condenseDays` computes each day that is over and has more rows in
  `stat_hour` than `SUM(hours)` in `stat_day` (so hours that came later from the backfill or the other host count), and
  only then `trimHours` deletes. A row from more hours is never replaced by one from fewer. Measured: 1500 dps,
  63 days in 24 s (once after the update), longest block 0.12 s; a normal day below 1 s. 64 bytes per row.
- **Tables** (schema v5): `stat_hour` is `WITHOUT ROWID` with `PRIMARY KEY (ts, dp)`, clustered by
  time: the hourly rows and the backfill are appended (few pages, small WAL; a key `(dp, ts)` costs
  ~1500 scattered pages per hour), index `(bf, ts)` for `statHourBounds`. `profile` is
  `PRIMARY KEY (how, dp)`, so the detector reads the hours it needs. No hourly profile update.
- **Backfill** (`prepare` after the start, in the background): the hours from the start of the
  recording (at most 8 weeks) to the first live hour are computed from events, keyframes and
  `agg5` with the same `HourStats`, in steps of 2 hours (stored per step, so an interrupted run
  continues after the last backfilled hour). Hours without a keyframe (instance not running) give
  no rows; only a keyframe of a start (not at the full hour, or after a gap) changes values, an
  hourly one holds values within the dead band. Aggregated dps: the 5 minute means, min/max of
  `agg5`. Rows are marked `bf = 1`: the recording knows no updates without a change and no changes
  held back by the filter, so updates, changes, gaps and `liveSince` of the baseline come from
  live rows only. Measured: 8 weeks of 1500 dps (2 million rows) in 48 s, longest block 0.3 s.
- **Daily rebuild** (`rebuild`, with the retention, after the backfill, at start if older than a
  day; a call while running runs it once more): `ProfileBuilder` reads `stat_hour` of the last
  `PROFILE_WEEKS` = 8 weeks (forgets seasons) in steps of 6 hours, the durations of the active state
  of windows, doors and lights (`onP95`, `onCount`) from the raw events week by week, then writes
  the profile hour of the week by hour of the week, with pauses (`DetectorHost.pause`). Measured:
  2 million rows in 16 s, longest block 0.13 s (one `GROUP BY dp, how` took 20 to 60 s).
- **Learned**: `since` (backfilled hours count) at least `anoLearnDays` (14) days ago. Silent sensor
  and racing need the counted updates: `ratesLearned`, `liveSince` at least half of that ago.
  Profiles are pooled: the hour of the week ±1 hour and the same hour ±1 on all 7 days
  (`poolProfile`, loaded once per hour for all dps).
- **Rules** (texts with room + name, `durationText`):
  - `value` (continuous/aggregated numbers that are levels, `hasLevel`: no counters, energy, time):
    z > `anoZ` against the pooled mean and outside the observed min/max, for `anoValueMinutes`.
    Not while the sensor is silent (its last value is no measurement).
  - `rare` (discrete, windows/doors, motion, light; on a change to active): share of the weeks with
    activity in that hour below `anoRareShare` % both for the week hour and for the hour of all days.
    While the absence state (`simTrigger`) reports absence, every motion and opening of doors and
    windows. The lights of a running simulation never.
  - `silent`: no update for max(4 x usual gap, `anoSilentHours`, 1.5 x longest gap); not for
    datapoints that usually report less often than `anoSilentHours`.
  - `long` (windows/doors, light): active longer than max(`anoLongFactor` x `onP95`, 30 min), needs
    5 recorded durations.
  - `cold` (windows/doors): open while the outdoor temperature (`anoOutdoor`, else the first recorded
    weather `value.temperature*` without forecast/min/max/feel/dew/day) is below `anoColdTemp` for
    `anoColdMinutes`; needs no profile. Exceptions in `anoColdRules` (`coldLimit`): the state itself (or the
    target of its alias) wins over its channel, device and room.
  - `racing`: the hourly changes >= 60 and > `anoRacingFactor` x usual; also every throttling by the
    burst limit (`onThrottle`, no profile needed).
- **No anomalies** for `NO_ANOMALY_CATEGORIES` (`navigation`): a boat travels, and its instruments are silent in the
  harbour. `check()`, the hourly racing check and `onThrottle` skip them.
- **Tracker**: conditions (`value`, `silent`, `long`, `cold`) run until they no longer hold (`endTs`);
  events (`rare`, `racing`) stay open 12 h (`EVENT_OPEN`). At most one anomaly per dp and rule within
  `anoQuietHours`; an acknowledged condition is not raised again before it ended. Restored from the
  table `anomaly` after a restart.
- **Output**: `anomaly.active` / `count` / `list` (JSON, at most 50) / `last`; `anomaly.ack` (button)
  acknowledges all. Every new anomaly: `registerNotification('recorder', 'anomaly', text)` with
  `anoNotify` (scope in io-package `notifications`, top level) and `sendTo(anoInstance, 'send',
  { text, message, title, subject })`.

### Recording path

1. `onStateChange` encodes the value and compares it with the value cache (the latest value, also
   if it was not stored). Timestamp-only updates are dropped. Value changes are counted for the
   rate. Numbers of class "aggregated" go to the `Aggregator` instead (every sample, also
   unchanged ones); finished intervals are written with the next flush into `agg5`, running ones
   on unload. Class "discarded" is only counted.
2. The `ChangeFilter` decides: "discrete" stores every change of value or ack; "continuous"
   applies the rule of the role (dead band absolute or in %, minimum interval with the latest value
   stored when it is over, heartbeat for changes within the dead band; ack-only changes are not
   stored). Every datapoint is throttled to `burstLimit` stored changes per minute, unless its
   custom `filter` is `all`. Held changes are stored by `due()` with every flush, all of them on
   unload (`takeHeld`). The base of the dead band after a start is the initial value.
3. Every full hour `RateMeter` gives the changes per minute (`nextRate`: high above `highRate`,
   normal again below half of it). The rates go to the table `rate`; if a classification
   changes, the selection runs again: high-frequency numbers become "aggregated", other states
   above `burstLimit` per minute "discarded". The custom `filter` (`all`, `aggregate`) overrides.
4. Events go into `buffer`; the flush timer (`flushInterval`, default 30 s) writes them in one
   transaction per week file. A buffer of `MAX_BATCH` events is written immediately.
5. If writing fails, the events stay in the buffer (at most `MAX_BUFFER`, older ones are dropped
   with an error in the log).
6. Keyframes from the value cache at start and at every full hour, written together with the buffer.
7. Retention at start and daily at 03:30 local time: deletes week files completely before the cutoff
   and trims the oldest remaining file to the exact cutoff.

The own namespace is never recorded (the info states change with every write).

### Redundant pair

Both hosts run the instance (`common.redundancy.mode: "warm"`) and record into their own files
(`ownFiles`: js-controller does not copy them). js-controller ignores everything the instance on the slave
writes (states, objects); it must not notify or send anything by itself: `isActive`.

- `onReady` does everything for the recording first, then waits for `whenActive()` and calls `takeOver()`:
  replay, presence simulation, mirrors, import from powerprint, all states once more. What must only
  happen once in a pair belongs into `activate()`.
- `receiveCommands()`: the slave also gets changes with `ack: false`, needed for "who switched". Commands to the
  own namespace are ignored there, except `anomaly.ack`.
- **`RecorderStore`** (`syncRecords`): js-controller asks for the times this host was off, plus the time from the
  start to the next full hour (`getCompleteFrom`: `stat_hour` of the running hour is lost with a restart). The
  numbers `dp.id` / `src.id` differ on both hosts, everything goes with the object ID. Series: `datapoints`
  (first, the others need them), `events`, `aggregates:<oid>` (own index by dp), `keyframes`, `statistics`,
  `days`, `anomalies`, `runs`. An interval belongs to the time at which it is over. A page contains all values with its
  last time. Writing the same twice changes nothing.
- **Runs**: the ones of the other host replace the ones they overlap with, except complete own ones; the tracker
  of a running device continues from the state of the other host (`exportRuns`, `adoptRuns`).
- `host.json` in the data directory holds the address of the host that writes it. On the slave another
  address means a copy of the time with mode `cold`: it is deleted, and everything comes from the master.
- Messages only reach the master: what they change goes to the other host with `changeRecords`.

## Conventions

- Timers only via `this.setTimeout` / `this.setInterval`.
- No `any`; foreign data as interfaces in `src/lib/types.ts`.
- Unit tests are plain JS with `node:assert` in `test/unit/*.test.js` against `build/`.
