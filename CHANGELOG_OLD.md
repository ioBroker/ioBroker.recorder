# Older changes
## 0.3.6 (2026-12-21)
* (GermanBluefox) An include pattern with the full ID also records duplicates (a temperature in °F next to the one in °C, the target of an alias); before, they were left out if the automatic selection found them too. With a wildcard (`shelly.0.*`) duplicates are always left out

## 0.3.5 (2026-12-21)
* (GermanBluefox) A temperature in °F is not recorded automatically if the same temperature is recorded in °C (e.g. `temperatureF` / `temperatureC`, `Ext.temperature100F` / `Ext.temperature100C` of Shelly devices)

## 0.3.4 (2026-12-12)
* (GermanBluefox) The integration tests use @iobroker/testing 6.3.4, which sets up the test installation of js-controller 8 (0.3.3 was not published because of this)

## 0.3.3 (2026-12-12)
* (GermanBluefox) The admin tab "Time machine" is called "Recorder", so that it is clear which adapter it belongs to
* (GermanBluefox) Mirror states with settings of other adapters (`common.custom`, e.g. history) are not deleted anymore; a warning lists them

## 0.3.2 (2026-11-26)
* (GermanBluefox) Fixed the translations of the news of 0.3.1 (some were cut off); added `.vscode/settings.json` with the JSON schemas of io-package.json and the admin pages

## 0.3.1 (2026-11-25)
* (GermanBluefox) An alias that converts its value (read function, other type, scaling to or from %) does not replace its target anymore: both are recorded, and a request for the target is not answered from the alias

## 0.3.0 (2026-11-23)
* (GermanBluefox) Added the standard commands of the shared catalog: history.aggregate (one number for a period: min, max, avg, sum, count, delta, first, last, integral, duration) and history.lastChange; getEvents and getHistory are marked as history.getEvents and history.getHistory; `help` answers also `commands` with `write` and `standard`
* (GermanBluefox) Requires admin 7.6.20 or newer; fixed issues detected by the repository checker (#3)

## 0.2.0 (2026-11-19)
* (bluefox) The script that changed a state is recorded (`state.c` of javascript and other automations): `c` in `getSnapshot` and `getEvents`, `comment: true` in `getHistory`; the journal and the tiles of the time machine name it
* (bluefox) Declared `common.supportedMessages.help`, so AI agents (e.g. ioBroker.pi-agent) know that the instance describes its messages
* (bluefox) `meta.sqlite` gets schema version 6 (sources with the script); after the update, version 0.1.x cannot open it any more

## 0.1.3 (2026-11-19)
* (bluefox) README: description of `getSnapshot`, `getEvents` and `getTimeline`; German documentation in `docs/de/README.md`
* (bluefox) Message `help`: describes all messages and states for an AI agent (e.g. ioBroker.pi-agent); an unknown message answers with the list of messages

## 0.1.2 (2026-11-17)
* (bluefox) Requires admin 7.6.17 or newer
* (bluefox) Published with npm trusted publishing (provenance)

## 0.1.1 (2026-11-17)
* (bluefox) README: comparison with `history`, `sql` and `influxdb` as a table

## 0.1.0 (2026-11-17)
* (bluefox) Initial version: storage layer, batched writing, keyframes, retention
* (bluefox) Automatic selection of the states: type detector, rooms/functions, roles, rules, per-state settings, preview in the admin
* (bluefox) 5 minute aggregation for high-frequency values (energy)
* (bluefox) `getHistory`, `features`, `getEnabledDPs`, `enableHistory`, `disableHistory` like `history`, `sql` and `influxdb`; `common.getHistory`, so that admin and echarts offer the instance
* (bluefox) Frequency filter (dead band, minimum interval, heartbeat, throttling) and classification of high-frequency states by their measured rate
* (bluefox) Walk into the past: `getSnapshot`, `getEvents`, `getTimeline`, replay with mirror states and the admin tab "Time machine"
* (bluefox) Presence simulation: replays the switching of lights and blinds of a recorded day at home, started by an absence state or by hand
* (bluefox) Anomaly detection: hourly statistics and weekly profiles, six rules (unusual value, rare activity, silent sensor, open too long, window open in the cold, racing datapoint), states and ioBroker notifications
* (bluefox) Anomaly detection learns from the existing recording; the profiles are rebuilt in small steps
