/**
 * The answer of `help`: what the instance answers, written for an AI agent (e.g. ioBroker.pi-agent, or
 * the MCP server with `send_to`). Keep it in sync with `onMessage` in main.ts and the README.
 */
import { CATEGORIES } from './categories';

/**
 * The commands `onMessage` answers; `write` = it changes something; `standard` = it follows the shared catalog of
 * sendTo commands (HELP.md of ioBroker.assistant), the same in history, sql, influxdb and recorder
 */
export const COMMANDS: { command: string; write: boolean; standard?: string }[] = [
    { command: 'help', write: false },
    { command: 'getSnapshot', write: false },
    { command: 'getEvents', write: false, standard: 'history.getEvents' },
    { command: 'getTimeline', write: false },
    { command: 'getHistory', write: false, standard: 'history.getHistory' },
    { command: 'aggregate', write: false, standard: 'history.aggregate' },
    { command: 'lastChange', write: false, standard: 'history.lastChange' },
    { command: 'getDailyValues', write: false },
    { command: 'getDatapoints', write: false },
    { command: 'getRawEntries', write: false },
    { command: 'getRuns', write: false },
    { command: 'getRunDevices', write: false },
    { command: 'rebuildRuns', write: true },
    { command: 'getSelection', write: false },
    { command: 'getAnomalies', write: false },
    { command: 'getProfile', write: false },
    { command: 'ackAnomaly', write: true },
    { command: 'getSimulationPlan', write: false },
    { command: 'enableHistory', write: true },
    { command: 'disableHistory', write: true },
    { command: 'getEnabledDPs', write: false },
    { command: 'features', write: false },
    { command: 'recalculate', write: true },
    { command: 'previewSelection', write: false },
    { command: 'getHighFrequency', write: false },
    { command: 'getAnomalyInfo', write: false },
];

export const HELP = `ioBroker.recorder: records the relevant states of the house by itself (no setting per state) for 1 to 90
days, every change with who made it. It answers what the house looked like at any moment, what changed and who
did it, when which device ran and what that cost, and what is unusual (anomaly detection); it plays a recorded
day while nobody is at home (presence simulation).

Times (ts, start, end): milliseconds since 1970, or a text such as "2026-11-16T20:00" = local time of the ioBroker
host. Times in the answers are milliseconds since 1970.
Filters of getSnapshot, getEvents and getTimeline, each one value or a list (values OR, filters AND):
- room: the name of a room as in the answers (language of the system, case-insensitive), e.g. "Bad"
- category: ${CATEGORIES.map(c => c.key).join(', ')}
- ids: object IDs
- src (getEvents, getTimeline): user (admin, vis, apps, voice assistants, chat), script, adapter (the devices),
  system. A switch pressed on the wall is src adapter with ack true (no command before it), not user.
  c (in the answers, src script only): the script that changed it, e.g. "script.js.common.Light" (javascript).

Commands (sendTo recorder.0): getEvents, getHistory, aggregate and lastChange are standard commands of the shared
catalog of ioBroker (family history): the same names, parameters and answers in history, sql, influxdb and recorder.
- getSnapshot {ts?, room?, category?, ids?}: the value of every recorded state at ts (default now):
  {ts, keyframe, states: [{id, name, room, category, unit, val, text?, lc, from?, user?, c?, src?}]}.
  text = the meaning of the value (e.g. "open"). lc = time of the last change only if it was within about the
  hour before ts, else null (null does not mean "never changed"). keyframe null: nothing recorded before ts.
- getEvents {start?, end?, room?, category?, ids?, src?, limit?, newest?}: the changes in [start, end] (default
  the last hour), oldest first: {events: [{ts, id, name, room, val, text?, ack, from, user?, c?, src}], more}.
  ack false = a command, ack true = confirmation or measurement of the device (a command from a vis gives two
  entries). limit default 1000, at most 10000; more = there were more; newest = the newest ones instead of the
  oldest. High-frequency values (power, energy) are not listed: use getHistory.
- getTimeline {start?, end?, buckets?, room?, category?, ids?, src?}: number of changes per interval (default
  the last 24 h in 100 buckets): {start, step, counts, first}; first = since when anything is recorded.
- getHistory {id, options: {start?, end?, aggregate?, step?, count?, from?, comment?}}: the course of one state as
  with history, sql and influxdb: {result: [{ts, val}]}, from: also from and user, comment: also c (the script).
  aggregate none or onchange = the stored values; average (the default), min, max, minmax, total, percentile,
  integral = one value per step.
- aggregate {id, start, end?, fn, value?}: one number for a period: {value, ts?, unit?, count}. fn: min, max (ts =
  when), avg (the mean of the stored values), sum, count (with value: how often the state became it, e.g. true),
  delta (how much a counter rose, resets included), first, last, integral (value × hours: W gives Wh), duration
  (with value: how many seconds the state had it). end: default now. count: the stored values in the period, at
  most 50000 (else reason TOO_MANY_VALUES). Errors: {error, reason} (reason BAD_REQUEST for a wrong parameter).
  Computed from the values of getHistory (aggregate none; high-frequency values: the means per 5 minutes).
- lastChange {id, value?, before?}: when the state last changed (to value): {ts, val}; before: only the values
  before this time. Reason NOT_FOUND if it never had the value; only the newest 10000 stored values are searched:
  limited true = it had it already then.
- getDailyValues {id, start?, end?}: one row per day of a number or a boolean, kept for 10 years, longer than the
  single values: {unit, kind, first, last, days: [{day, min, max, avg, last, use, on, changes, hours}]}. start, end:
  days such as "2026-12-25" (default the last 30 days, at most until yesterday). use = how much a counter rose that day,
  on = seconds in the active state, hours = hours with data (24 for a complete day). For "more than last month or last
  year?": ask twice and compare the sums of use or on, or the means of avg, over the same number of days.
- getDatapoints {}: everything with stored data, also states that are not recorded anymore: {result: [{id, type, name,
  room, func, category, unit, active, values, daily}]}; values: single values are kept, daily: getDailyValues has it.
- getRawEntries {id, start?, end?, limit?, offset?, sort?, noTotal?}: the stored values page by page, newest first
  (sort asc: oldest first), limit default 100, at most 5000: {result: [{ts, val, text?, ack, from?, user?, c?, src}],
  total}. High-frequency values: the 5 minute intervals {ts (start), val (mean), min, max, last}. To look for something
  prefer getHistory, aggregate or getEvents.
- getRuns {start?, end?, room?, func?, category?, device?, groupBy?, limit?}: when which device ran, how long, and
  what it needed: the runs that started in the period (default the last 24 h), newest first: {runs: [{device, name,
  room, func, start, end (null: still running), duration (ms), energy (kWh), cost, maxPower (W)}], total: {count,
  running, duration, energy, cost}, groups?, more, currency}. A washing cycle, a light that was on, a window that
  was open are runs. func: names of functions, e.g. "Haushaltsgeräte"; device: IDs from getRunDevices; several
  values as a list. groupBy: room, func, device, category or day: groups = the sums of each. total and groups count
  all runs, runs only the newest limit (default 1000). energy null: not measured; cost null: no price known.
  estimated true: no measurement, powerprint recognized the device in the power of the house: say so to the user.
  The runs are kept for good, longer than everything else.
- getRunDevices: the devices with runs: {devices: [{device, name, room, func, kind, measured, active, running}],
  kind: power, switch or estimated (from powerprint);
  first (start of the oldest run), busy (true: the past is still being computed)}.
- rebuildRuns: computes the runs of the recorded period anew, e.g. after other thresholds were set.
- getSelection: every recorded state: [{id, name, room, func, category, cls, reason}]; the room names to filter
  by, reason = why it is recorded.
- getAnomalies {start?, end?, open?, limit?}: the anomalies (default the last 7 days; open: only the open ones):
  {anomalies: [{id, ts, endTs, ackTs, rule, oid, name, room, val, text}]}; text explains it. rule: value
  (unusual value), rare (rare activity; also every motion or opening while away), silent (the sensor sends
  nothing), long (open or on unusually long), cold (window open in the cold), racing (far too many changes).
- getProfile {id}: what is usual for a state in each hour of the week (how 0 = Monday 0:00 local time):
  {learned, profile: [{how, n, mean, sd, min, max, pActive (share of the time active), avgChanges}]}.
- ackAnomaly {id?}: acknowledges one anomaly, without id all of them: {count}.
- getSimulationPlan {}: today's plan of the presence simulation: {source (the recorded day), actions: [{ts, id,
  name, room, val}]}.
- enableHistory {id} / disableHistory {id}: always record / never record a state (the selection follows
  within 30 s).
- getEnabledDPs, features, recalculate: for charts and the settings. previewSelection, getHighFrequency,
  getAnomalyInfo: HTML for the settings, not for agents.

States (recorder.0.*): simulation.enabled (true / false starts and stops the presence simulation, which
switches real lights and blinds; it must be enabled in the settings), simulation.sourceDay / nextAction /
lastAction, anomaly.active / count / list / last, anomaly.ack (acknowledges all), replay.time / speed / active
(plays the past into the states recorder.0.mirror.*).

How to talk to the user:
- Name states by name and room, not by ID; give a value by its text if it has one, else with its unit; times
  in local time.
- Use the filters: a snapshot of the whole house is large. If a room gives nothing, take its name from
  getSelection.
- "Who did it": from (e.g. system.adapter.vis-2.0), user (e.g. system.user.admin) and src.
- For one number of a period (the highest value, how often, how long, how much) use aggregate, for "when was it
  last ..." lastChange.
- Only the states the recorder selected are recorded, and only for the retention (first of getTimeline). For a
  missing state say so; enableHistory records it from now on, if the user wants that.
- "Do we need more energy than last year?", "was this month colder?": getDailyValues; say from when there is data.
- "When did the washing machine run", "what did it cost", "how long was the light on": getRuns.
- ackAnomaly, enableHistory, disableHistory, rebuildRuns and simulation.enabled change something: only on the user's
  request.`;
