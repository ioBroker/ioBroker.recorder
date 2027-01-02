![Logo](../../admin/recorder.svg)
# ioBroker.recorder

Zeichnet alle relevanten Zustände einer ioBroker-Installation für einen einstellbaren Zeitraum auf
(ein Tag, eine Woche, ein Monat) - ohne jeden einzelnen Datenpunkt zu konfigurieren - und baut darauf
drei Funktionen auf:

- **Zeitreise**: der Zustand des ganzen Hauses zu jedem Zeitpunkt, auch als Wiedergabe
- **Anwesenheitssimulation**: spielt das manuelle Schalten von Lichtern und Rollläden eines
  vergangenen Tages nach
- **Anomalieerkennung**: Werte und Aktivitäten, die nicht zum üblichen Wochenmuster passen

> **Status:** frühe Entwicklung. Alle sechs Meilensteine des Plans sind umgesetzt; die Langzeittests
> auf echten Installationen laufen noch.

English documentation, changelog and license: [README.md](../../README.md)

## Auswahl der Datenpunkte

Die Datenpunkte werden automatisch in vier Stufen ausgewählt; eine spätere Stufe überschreibt eine
frühere:

1. Der Type-Detector erkennt Geräte (Licht, Rollladen, Thermostat, Fenster ...) und die Bedeutung
   ihrer Datenpunkte. Übernommen werden nur aussagekräftige Datenpunkte: keine Batterie,
   Signalstärke oder Erreichbarkeit.
2. Optional nur Datenpunkte, die einem Raum oder einer Funktion zugeordnet sind.
3. Für Datenpunkte ohne erkanntes Gerät entscheidet die Rolle (z. B. `value.temperature`).
4. Ein- und Ausschlussmuster sowie pro Datenpunkt "immer aufzeichnen" / "nie aufzeichnen" im
   Objektbrowser (Custom-Einstellungen).

Doppelte Datenpunkte werden automatisch weggelassen: das Ziel eines Alias, der den Wert unverändert
weitergibt (der Alias wird aufgezeichnet), und eine Temperatur in °F neben derselben Temperatur in
°C (z. B. `temperatureF` / `temperatureC` bei Shelly-Geräten). Soll ein solcher Datenpunkt trotzdem
aufgezeichnet werden, muss er mit seiner vollen ID in einem Einschlussmuster stehen oder auf "immer
aufzeichnen" gesetzt sein; ein Muster mit `*` genügt nicht.

Ebenfalls weggelassen werden Wettervorhersagen (aufgezeichnet wird nur das aktuelle Wetter) und Schalter, die
ein Adapter nur für sich selbst anlegt: `scriptEnabled` von javascript und `#includeInAllQuery` von alexa2.
Ein Einschlussmuster (z. B. `*.ForecastDaily.*`) zeichnet sie trotzdem auf.

Die Kategorien Licht, Beschattung, Heizung und Klima, Fenster und Türen, Sicherheit, Schalter und
Steckdosen, Medien, Wetter, Energie sowie Boot und Navigation lassen sich jeweils abschalten, aufzeichnen oder zu
5-Minuten-Werten aggregieren. Bewegung und Anwesenheit sind zum Schutz der Privatsphäre
standardmäßig **aus**; Energie wird standardmäßig aggregiert.

### Boot und Navigation

Eine Adapterinstanz mit den Instrumenten eines Boots (`nmea`, Signal K) erkennt der recorder an Rollen, die nur ein Boot
hat: Fahrt durchs Wasser und über Grund, Kurs über Grund, Tiefe und Drift (`value.speed.overwater`,
`value.speed.overground`, `value.direction.overground`, `value.depth`, `value.drift`, `value.nautical.*`). In einer solchen
Instanz, und nur dort, gehören auch diese Werte zur Kategorie "Boot und Navigation": der Wind (`value.speed.wind`,
`value.direction.wind`), der Steuerkurs und die anderen Richtungen, Geschwindigkeiten, Entfernungen (Logge, Entfernung
zum Wegpunkt), die Position (`value.gps.latitude`, `value.gps.longitude`) und die Drehzahl des Motors (Einheit rpm).
Dieselben Rollen anderswo sind kein Boot: Der Wind eines Wetteradapters, die Position eines Handys und die Richtung
eines Rollladenmotors bleiben draußen. Bei einem Alias zählt statt der Instanz der erste Ordner (`alias.0.Boot`).

Die Werte eines Boots ändern sich jede Sekunde und werden bald zu 5-Minuten-Werten aggregiert. Richtungen (Rollen
`value.direction*` und `value.nautical*` mit der Einheit °) und der Längengrad liegen auf einem Kreis: Mittelwert,
Minimum und Maximum gehen den kurzen Weg, 350° und 10° ergeben also 0°, nicht 180°. Das Minimum eines Intervalls kann
dann größer als sein Maximum sein (350 ... 10: der Bogen über Nord), eine ganze Drehung ergibt 0 ... 360. `getHistory`
aggregiert sie genauso (`average`, `min`, `max`, `minmax`, `percentile`, `quantile`). Die Tageswerte einer Richtung
haben ihren Mittelwert, aber kein Minimum und Maximum. Das Boot bleibt aus der Anomalieerkennung heraus: Es ist
unterwegs, seine Werte folgen keiner Woche.

Der Reiter "Vorschau" in den Instanzeinstellungen zeigt schon vor dem Speichern, welche Datenpunkte
aufgezeichnet würden, mit Begründung und geschätzter Größe. Die Schätzung enthält auch die Statistik, die
nicht von der Aufbewahrung abhängt: Stundenwerte für die Anomalieerkennung (8 Wochen, rund 0,1 MB pro
Datenpunkt) und Tageswerte (10 Jahre, rund 0,02 MB pro Datenpunkt und Jahr).

## Frequenzfilter

Nicht jede Änderung ist es wert, gespeichert zu werden. Jeder aufgezeichnete Datenpunkt bekommt eine
Klasse:

- **diskret** (Schalter, Kontakte, Datenpunkte mit Werteliste): jede Änderung
- **kontinuierlich** (Zahlen): gespeichert, wenn sich der Wert mindestens um das Totband ändert,
  höchstens einmal pro Mindestabstand (dann der letzte Wert), und kleine Änderungen nach dem Heartbeat
- **aggregiert** (Energie und Zahlen, die sich im Stundenmittel mehr als 6-mal pro Minute ändern):
  5-Minuten-Werte (Minimum, Maximum, Mittelwert, letzter Wert)
- **verworfen**: andere Datenpunkte, die sich im Mittel mehr als 60-mal pro Minute ändern

| Rolle                                     | Totband    | Mindestabstand | Heartbeat  |
|-------------------------------------------|------------|----------------|------------|
| `value.temperature`, `level.temperature`  | 0,2        | 60 s           | 1 h        |
| `value.humidity`                          | 2          | 60 s           | 1 h        |
| `value.brightness`                        | 10 %       | 60 s           | 1 h        |
| `level.dimmer`, `level.blind`             | 1          | 0 s            | keiner     |
| `value.power`                             | 5 %        | 60 s           | 15 min     |
| `value.gps.latitude`, `value.gps.longitude` | 0,0001   | 60 s           | 1 h        |
| `value.speed`, `value.drift`, `value.depth` | 0,1      | 60 s           | 1 h        |
| Richtungen in ° (der kurze Weg)           | 1          | 60 s           | 1 h        |
| andere Zahlen                             | 1 %        | 60 s           | 1 h        |

Der Reiter "Regeln" überschreibt diese Werte pro Rolle. Ein Datenpunkt, der sich plötzlich mehr als
60-mal pro Minute ändert (ein defekter Sensor), wird gedrosselt und im Log gemeldet. Der Reiter
"Hochfrequent" listet die gemessenen Raten. Pro Datenpunkt kann "Filter" im Objektbrowser "jede
Änderung" oder "aggregieren" erzwingen.

## Daten lesen

`getHistory` funktioniert wie bei `history`, `sql` und `influxdb` (dieselben Optionen, dieselbe
Aggregation über `@iobroker/aggregate`), sodass Diagramme und Skripte den Recorder als Quelle nutzen
können:

```js
sendTo('recorder.0', 'getHistory', {
    id: 'hm-rpc.0.ABC.1.LEVEL',
    options: { start: Date.now() - 86400000, aggregate: 'none', from: true },
}, result => console.log(result.result));
```

Datenpunkte, die zu 5 Minuten aggregiert werden (Energie), liefern einen Wert pro Intervall. `from: true`
liefert zusätzlich `from` und `user`, `comment: true` (wie bei `history`) liefert `c`: das Skript, das den
Wert geändert hat (javascript schreibt es in `state.c`, z. B. `script.js.common.Licht`).
`enableHistory` / `disableHistory` setzen "immer aufzeichnen" / "nie aufzeichnen" für einen
Datenpunkt.

### Datenbrowser

Die Seite **Daten** im Admin-Reiter **Recorder** zeigt die gespeicherten Werte selbst, wie der Datenbrowser von
`history`, `sql` und `influxdb`: links alle Datenpunkte mit Daten, auch die nicht mehr aufgezeichneten, rechts die Werte
des gewählten mit Zeit, Bestätigung und wer es war. Die Seite sortiert, blättert, filtert nach Zeit und exportiert den
ganzen Zeitraum als CSV oder JSON. Ein hochfrequenter Datenpunkt hat stattdessen 5-Minuten-Intervalle (Mittelwert,
Minimum, Maximum, letzter Wert). Ändern oder Löschen ist nicht möglich: Der Recorder behält, was passiert ist.

Skripte bekommen dasselbe mit den Nachrichten von `history`, `sql` und `influxdb`:

```js
sendTo('recorder.0', 'getDatapoints', {}, ({ result }) => {
    // [{ id, type: 'Number' | 'String' | 'Boolean', name, room, func, category, role, unit, active, values, daily }]
    // values: getRawEntries hat etwas, daily: getDailyValues hat etwas
});
sendTo('recorder.0', 'getRawEntries', {
    id: 'hm-rpc.0.ABC.1.LEVEL',
    start: '2026-12-24T00:00',   // optional, eingeschlossen, ebenso wie end
    limit: 100,                  // Standard 100, höchstens 5000
    offset: 0,
    sort: 'desc',                // neueste zuerst (Standard), oder 'asc'
    noTotal: false,              // true: Einträge nicht zählen, zum seitenweisen Lesen
}, ({ result, total }) => {
    // [{ ts, val, text, ack, from, user, c, src }], bei 5-Minuten-Intervallen [{ ts, val, min, max, last }]
});
```

## Zeitreise

Der Admin-Reiter **Recorder** (Zeitmaschine) zeigt den Zustand jedes Raums zu jedem Zeitpunkt des
aufgezeichneten Zeitraums:

- ein Zeitstrahl mit der Dichte der Änderungen; ziehen, klicken oder Pfeiltasten
- Wiedergabe / Pause mit 1x, 10x, 60x, 600x oder 3600x Geschwindigkeit
- Kacheln pro Raum mit Lichtern, Fenstern, Klima, Rollläden ... und das Journal der Änderungen vor
  dem Cursor ("07:12 Bad · Licht **an** (admin)")
- Filter für Raum, Kategorie und "nur manuelle Aktionen"

**Wiedergabe in Datenpunkte:** `recorder.0.replay.time` (beschreibbar: Sprung),
`recorder.0.replay.speed` und `recorder.0.replay.active` spielen die Vergangenheit in der Instanz
selbst ab. Mit "Spiegel-Datenpunkte für die Wiedergabe" bekommt jeder aufgezeichnete Datenpunkt eine
schreibgeschützte Kopie `recorder.0.mirror.<ID mit _>`, die den wiedergegebenen Wert zeigt. So kann
ein vis-Projekt die Vergangenheit anzeigen, ohne die echten Geräte zu schalten.

### Nachrichten für Skripte, vis und den MCP-Server

Der Reiter verwendet drei Nachrichten, die jedem zur Verfügung stehen:

| Nachricht     | Beantwortet die Frage                                      | Ergebnis                             |
|---------------|------------------------------------------------------------|--------------------------------------|
| `getSnapshot` | Wie war der Zustand des Hauses zum Zeitpunkt T?            | ein Wert pro Datenpunkt              |
| `getEvents`   | Was hat sich zwischen A und B geändert, und wer war es?    | Liste der Änderungen (Journal)       |
| `getTimeline` | Wann war wie viel los?                                     | Anzahl der Änderungen pro Intervall  |

#### Gemeinsame Regeln

**Aufruf** im JavaScript-Adapter mit Callback oder mit `sendToAsync`, im Browser mit
`socket.sendTo('recorder.0', ...)`, über den MCP-Server mit `send_to`:

```js
sendTo('recorder.0', 'getSnapshot', { ts: '2026-11-16T20:00' }, answer => { /* ... */ });
const answer = await sendToAsync('recorder.0', 'getEvents', { src: 'user' });
```

**Zeitangaben** (`ts`, `start`, `end`): Millisekunden seit 1970, eine Zahl als String oder alles, was
`new Date()` versteht, z. B. `'2026-11-16T20:00'`. Ohne Zeitzone gilt die **lokale Zeit des
ioBroker-Hosts**.

**Filter** (bei allen drei Nachrichten; jeweils ein einzelner Wert oder ein Array):

| Filter     | Bedeutung                                                                                                            | Vergleich                                                                             |
|------------|----------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------|
| `room`     | Name des Raum-Enums in der Systemsprache, z. B. `'Wohnzimmer'`                                                       | Groß-/Kleinschreibung egal; ein Datenpunkt in mehreren Räumen passt zu jedem davon    |
| `category` | `light`, `shading`, `climate`, `windowsDoors`, `motion`, `security`, `sockets`, `media`, `weather`, `energy`          | Groß-/Kleinschreibung egal                                                            |
| `ids`      | Objekt-IDs                                                                                                           | exakt                                                                                 |
| `src`      | `user`, `script`, `adapter`, `system` (nur `getEvents` und `getTimeline`)                                            |                                                                                       |

Die Werte eines Filters sind ODER-verknüpft (`room: ['Bad', 'Küche']`), verschiedene Filter
UND-verknüpft (`room: 'Bad', category: 'light'` liefert nur die Lichter im Bad).

**Quellen** (`src`) werden aus `state.from` abgeleitet:

| `src`     | `from` ist ...                                                                                                                                          |
|-----------|---------------------------------------------------------------------------------------------------------------------------------------------------------|
| `user`    | eine Bedienoberfläche oder ein Sprach- bzw. Chat-Kanal: admin, web, vis, vis-2, material, iqontrol, jarvis, lovelace, cloud, iot, alexa2, matter, telegram, mcp, rest-api ... |
| `script`  | javascript, scenes, node-red, scheduler, alarm, flow, ai-server                                                                                         |
| `adapter` | jeder andere Adapter, also die Geräte-Adapter (hm-rpc, zigbee, shelly ...)                                                                              |
| `system`  | `system.host.*` oder unbekannt                                                                                                                          |

Ein Druck auf einen **Wandschalter** kommt als Bestätigung (`ack: true`) vom Geräte-Adapter und hat
deshalb `src: 'adapter'`, nicht `user`.

**Antworten** enthalten immer `ms` (Rechenzeit). Bei einem Fehler lautet die Antwort
`{ error: '...' }`, z. B. `'The instance is not ready yet'` direkt nach dem Start.

**Stammdaten**: `name`, `room`, `category` und `unit` sind die *aktuellen*. Ein Gerät, das seitdem
umbenannt oder in einen anderen Raum verschoben wurde, erscheint mit seinem neuen Namen und Raum.

#### `getSnapshot`: der Zustand zu einem Zeitpunkt

Anfrage: `{ ts?, room?, category?, ids? }`. `ts` ist standardmäßig jetzt; ein Zeitpunkt in der Zukunft
wird auf jetzt gesetzt.

So wird der Zustand berechnet:

1. Zu jeder vollen Stunde (und beim Start) schreibt die Instanz einen **Keyframe** mit den Werten
   aller aufgezeichneten Datenpunkte. Grundlage ist der neueste Keyframe zum oder vor `ts`.
2. Darauf werden alle gespeicherten Änderungen im Zeitraum (Keyframe, `ts`] angewendet, einschließlich
   des noch nicht geschriebenen Puffers.
3. Datenpunkte der Klasse "aggregiert" (hochfrequent, z. B. Leistung) bekommen den letzten Wert des
   neuesten **abgeschlossenen** 5-Minuten-Intervalls vor `ts`.

Es wird also höchstens etwa eine Stunde Änderungen gelesen; gemessen: etwa 15 ms für 1.000
Datenpunkte.

Antwort:

```ts
{
    ts: number,               // der angefragte Zeitpunkt (höchstens jetzt)
    keyframe: number | null,  // Zeit des verwendeten Keyframes; null: vor ts wurde nichts aufgezeichnet
    states: [{
        id, name, room, func, category, role, unit,
        val,                  // Wert mit seinem Typ (boolean, number, string)
        text?,                // Text aus common.states, z. B. 'offen' für 2
        lc: number | null,    // Zeit der Änderung, wenn sie zwischen Keyframe und ts liegt, sonst null
        ack?, from?, user?, c?, src?, // nur wenn lc gesetzt ist (der Wert stammt aus einer Änderung)
        aggregated?: true,    // letzter Wert eines 5-Minuten-Intervalls
    }],                       // nach id sortiert
    ms: number,
}
```

Gut zu wissen:

- **`lc: null` heißt nicht "nie geändert"**, sondern nur "seit dem Keyframe davor nicht geändert"
  (höchstens etwa eine Stunde vor `ts`). Wann sich der Wert wirklich zuletzt geändert hat, beantwortet
  `getHistory` oder `getEvents` mit längerem Zeitraum.
- Der Wert eines aggregierten Datenpunkts kann bis zu 5 Minuten alt sein; sein `lc` ist das Ende des
  Intervalls.
- `getSnapshot` hat keinen `src`-Filter: Ein Snapshot ist ein Zustand, keine Liste von Aktionen.
- `keyframe: null` mit leerem `states`: `ts` liegt vor dem Beginn der Aufzeichnung oder vor der
  Aufbewahrungsgrenze.

```js
// Welche Lichter brannten gestern um 23:00?
sendTo('recorder.0', 'getSnapshot', { ts: '2026-11-18T23:00', category: 'light' }, a => {
    const on = a.states.filter(s => s.val === true || (typeof s.val === 'number' && s.val > 0));
    log(on.map(s => `${s.room}: ${s.name}`).join('\n'));
});

// Waren um 2 Uhr nachts Fenster offen? (true oder 1/2 = gekippt/offen)
sendTo('recorder.0', 'getSnapshot', { ts: '2026-11-19T02:00', category: 'windowsDoors' }, a =>
    log(a.states
        .filter(s => s.val === true || (typeof s.val === 'number' && s.val > 0))
        .map(s => `${s.room} ${s.name}: ${s.text ?? s.val}`)));

// Was war um 18:00 anders als um 08:00?
const morning = await sendToAsync('recorder.0', 'getSnapshot', { ts: '2026-11-19T08:00' });
const evening = await sendToAsync('recorder.0', 'getSnapshot', { ts: '2026-11-19T18:00' });
const before = new Map(morning.states.map(s => [s.id, s.val]));
for (const s of evening.states) {
    if (before.get(s.id) !== s.val) {
        log(`${s.name}: ${before.get(s.id)} -> ${s.val}`);
    }
}
```

#### `getEvents`: die Änderungen in einem Zeitraum

Anfrage:

```ts
{
    start?,     // Standard: end - 1 Stunde
    end?,       // Standard: jetzt
    room?, category?, ids?,
    src?,       // z. B. 'user' für nur manuelle Aktionen
    limit?,     // Standard 1000, höchstens 10000
    newest?,    // bei mehr als limit Änderungen: die neuesten statt der ältesten
}
```

Der Zeitraum schließt beide Grenzen ein, [start, end]; vertauschte Grenzen werden zurückgetauscht.

Antwort:

```ts
{
    events: [{
        ts, id, name, room, category, role, unit,
        val, text?,
        ack: boolean,   // false: Befehl, true: Bestätigung oder Messung des Geräts
        from?, user?,   // z. B. 'system.adapter.vis-2.0', 'system.user.admin'
        c?,             // nur bei src script: das Skript, z. B. 'script.js.common.Licht' (javascript)
        src,            // user | script | adapter | system
    }],
    more: boolean,      // es gab mehr als limit Änderungen
    ms: number,
}
```

`events` ist **immer aufsteigend nach Zeit sortiert**, auch mit `newest: true`; `newest` entscheidet
nur, welche `limit` Änderungen zurückkommen.

Gut zu wissen:

- **Befehl und Bestätigung sind zwei Einträge.** Ein über vis geschaltetes Licht ergibt einen Eintrag
  mit `ack: false, src: 'user'` (vis) und kurz danach einen mit `ack: true, src: 'adapter'`
  (Geräte-Adapter). Mit `src: 'user'` bleibt nur der Befehl übrig.
- **Wandschalter** sind Bestätigungen ohne vorausgehenden Befehl (`ack: true`, `src: 'adapter'`). Wer
  sie mit sehen will, fragt `src: ['user', 'adapter']` ab und wertet die Einträge selbst aus.
- **Aggregierte Datenpunkte** (Leistung, Energie, sehr häufige Sensoren) haben keine einzelnen
  Änderungen und erscheinen nicht; für sie gibt es `getHistory`.
- Gespeichert ist nur, was der **Frequenzfilter** durchgelassen hat: Kleine Änderungen einer
  Temperatur innerhalb des Totbands fehlen.
- **Blättern**: Bei `more: true` die nächste Seite mit `start` = letztes `ts` anfragen; Einträge mit
  genau diesem `ts` kommen doppelt und müssen übersprungen werden. Oder den Zeitraum verkürzen.

```js
// Was wurde in den letzten 24 Stunden von Hand geschaltet?
sendTo('recorder.0', 'getEvents', { start: Date.now() - 86400000, src: 'user' }, a => {
    for (const e of a.events) {
        log(`${new Date(e.ts).toLocaleTimeString()} ${e.room ?? ''} · ${e.name}: ${e.text ?? e.val} (${e.from})`);
    }
});

// Die letzten 20 Änderungen im Bad
sendTo('recorder.0', 'getEvents',
    { start: Date.now() - 7 * 86400000, room: 'Bad', limit: 20, newest: true }, a => log(a.events));

// Wer hat die Haustür gestern Abend geöffnet oder verriegelt?
sendTo('recorder.0', 'getEvents', {
    start: '2026-11-18T18:00',
    end: '2026-11-18T23:59',
    ids: ['hm-rpc.0.ABC123.1.STATE', 'nuki.0.door.lockState'],
}, a => log(a.events.map(e => `${e.ts} ${e.name}=${e.val} ack=${e.ack} ${e.from} ${e.user ?? ''}`)));
```

#### `getTimeline`: die Dichte der Änderungen

Anfrage: `{ start?, end?, buckets?, room?, category?, ids?, src? }`. `end` ist standardmäßig jetzt,
`start` gleich `end` - 24 Stunden, `buckets` gleich 100 (höchstens 2000).

Antwort:

```ts
{
    start: number,
    end: number,          // = start + step * buckets (kann etwas nach dem angefragten end liegen)
    step: number,         // Länge eines Intervalls in ms = ceil((end - start) / buckets), mindestens 1000
    counts: number[],     // buckets Einträge; counts[i] gilt für [start + i * step, start + (i + 1) * step)
    first: number | null, // der älteste aufgezeichnete Zeitpunkt (Keyframe oder Änderung)
    ms: number,
}
```

Gut zu wissen:

- Gezählt werden nur **bereits geschriebene** Änderungen: Der Puffer der letzten bis zu 30 s
  (`flushInterval`) fehlt am rechten Rand, und aggregierte Datenpunkte zählen nicht.
- `first` hängt nicht von den Filtern ab; es ist die linke Grenze eines Zeitstrahls oder Sliders
  ("aufgezeichnet seit ...").
- Typischer Ablauf: mit `getTimeline` die Spitzen finden, dann die Details des Intervalls `i` mit
  `getEvents` holen: `start: t.start + i * t.step, end: t.start + (i + 1) * t.step - 1`.

```js
// Aktivität pro Stunde in den letzten 7 Tagen, nur Bewegung
sendTo('recorder.0', 'getTimeline',
    { start: Date.now() - 7 * 86400000, buckets: 168, category: 'motion' }, t => {
    t.counts.forEach((n, i) => n && log(`${new Date(t.start + i * t.step).toLocaleString()}: ${n}`));
});

// Die unruhigste Viertelstunde der letzten Nacht und was dort passiert ist
const t = await sendToAsync('recorder.0', 'getTimeline',
    { start: '2026-11-18T22:00', end: '2026-11-19T06:00', buckets: 32 });
const i = t.counts.indexOf(Math.max(...t.counts));
const a = await sendToAsync('recorder.0', 'getEvents',
    { start: t.start + i * t.step, end: t.start + (i + 1) * t.step - 1 });
log(a.events);
```

#### Welche Nachricht wofür?

| Frage                                                                         | Nachricht                                                                      |
|-------------------------------------------------------------------------------|--------------------------------------------------------------------------------|
| "Wie sah es um 20:00 aus?", ein Zustand des Hauses für eine vis               | `getSnapshot`                                                                  |
| "Was ist passiert, und wer war es?", ein Protokoll, Fragen an eine KI         | `getEvents`                                                                    |
| "Wann lief die Waschmaschine, und was hat es gekostet?"                       | `getRuns` ([Abläufe](#abläufe-was-lief-wann-und-was-hat-es-gekostet))          |
| ein Zeitstrahl, eine Übersicht über die Aktivität                             | `getTimeline`                                                                  |
| der Verlauf eines Werts für ein Diagramm, aggregierte Werte                   | `getHistory`                                                                   |
| "Brauchen wir mehr Energie als letztes Jahr?", Tage der letzten Jahre         | `getDailyValues` ([Vergleich](#vergleich-mehr-oder-weniger-als-vorher))        |
| die gespeicherten Werte einzeln, ein Export                                   | `getRawEntries` ([Datenbrowser](#datenbrowser))                                |
| die Vergangenheit **in Datenpunkte** abspielen (eine vis ohne eigenes Skript) | `replay.time` / `replay.speed` / `replay.active` mit den Spiegel-Datenpunkten  |

## Abläufe: Was lief wann, und was hat es gekostet?

Ein Ablauf ist die Zeit vom Einschalten bis zum Ausschalten: ein Waschgang, ein Licht, das an war, ein
Fenster, das offen stand. Die Seite **Abläufe** im Admin-Reiter **Recorder** zeigt Gerät, Beginn, Ende, Dauer,
Energie und Kosten, dazu die Summen:

- Zeitraum: heute, gestern, 7 oder 30 Tage, dieser oder letzter Monat, dieses Jahr oder beliebige Tage
- Filter nach einer oder mehreren **Funktionen**, **Räumen** und Geräten
- gruppiert nach Funktion, Raum, Gerät oder Tag, oder als einfache Liste
- die Anteile der Funktionen, Räume oder Geräte an Energie, Kosten oder Dauer als Donut; ein Klick öffnet die Gruppe

**Welche Geräte?** Alle aufgezeichneten Geräte mit einem Raum oder einer Funktion. Ein Gerät mit Leistungsmessung
läuft, solange es mehr als *Läuft ab* (10 W) braucht. Eine Pause, die kürzer ist als *Beendet nach* (15 Minuten),
gehört zum Ablauf, deshalb bleibt eine Waschmaschine, die einweicht, ein Ablauf; das Ende ist der Beginn der letzten
Pause. Lichter, Fenster, Türen und Geräte ohne Messung laufen, solange sie an oder offen sind. Solaranlagen, Batterien
und das Netz bleiben außen vor. Ein Gerät, das tagelang läuft, wird um Mitternacht geteilt.

**Geräte ohne eigenen Zähler** kommen von [powerprint](https://github.com/ioBroker/ioBroker.powerprint), wenn es installiert
ist: Es erkennt sie in der Leistung des ganzen Hauses. Jedes dort bestätigte Gerät wird mit seinen bisherigen Abläufen
übernommen, auch ohne Raum und Funktion; zum Gruppieren weist man diese dem Geräteobjekt
`powerprint.0.devices.<Name>` zu. Die Energie ist geschätzt und mit "≈" markiert. Geräte mit eigenem Zähler müssen in
powerprint als gemessene Verbraucher eingetragen sein, sonst können sie doppelt erscheinen. Die Übernahme lässt sich in
den Einstellungen abschalten.

Die **Energie** kommt vom Energiezähler des Geräts, wenn er zur Leistung passt, sonst aus der Leistung. **Kosten**
brauchen einen Preis pro kWh in den Einstellungen: einen festen, oder einen Datenpunkt für wechselnde Preise
(`ct/kWh` wird erkannt).

Die Einstellungen stehen im Reiter **Abläufe** der Instanz, mit Ausnahmen für einzelne Geräte (andere Leistung, andere
Pause, ignorieren). Beim ersten Start werden die Abläufe des aufgezeichneten Zeitraums aus der Aufzeichnung berechnet.
Sie sind mit "≈" markiert: Wird die Leistung als 5-Minuten-Werte aufgezeichnet, sind die Zeiten nur auf etwa 5 Minuten
genau. Danach zählt jeder Wert. Die Abläufe bleiben dauerhaft erhalten, auch wenn die Aufzeichnung dieser Zeit gelöscht
wird.

**Nachrichten** für Skripte, vis und KI-Agenten:

```js
const { runs, total, groups } = await sendToAsync('recorder.0', 'getRuns', {
    start: '2026-12-01T00:00',            // Standard: die letzten 24 Stunden
    end: '2026-12-31T23:59',
    room: ['Bad', 'Küche'],               // auch func, category und device
    groupBy: 'device',                    // room, func, device, category oder day
});
// runs:   [{ device, name, room, func, category, start, end, duration, energy, cost, maxPower }], neueste zuerst
// total:  { count, running, duration, energy, cost }
// groups: [{ key, name, count, running, duration, energy, cost }]
```

Dauern sind in ms, Energien in kWh. `end: null` ist ein Gerät, das noch läuft, `energy: null` eines ohne Messung,
`cost: null` ein Ablauf ohne bekannten Preis. Ein Ablauf gehört zu dem Zeitraum, in dem er begonnen hat. `limit` (1000)
begrenzt nur `runs`; die Summen zählen alle. Ein Gerät in zwei Räumen zählt in beiden Gruppen, in `total` aber einmal.
`estimated: true` markiert einen Ablauf von powerprint.
`getRunDevices` listet die Geräte, `rebuildRuns` berechnet den aufgezeichneten Zeitraum neu.

## Vergleich: Mehr oder weniger als vorher?

Die Seite **Vergleich** im Admin-Reiter **Recorder** stellt eine Woche, einen Monat oder ein Jahr eines Datenpunkts neben
den Zeitraum ein Jahr zuvor, oder neben die Vorwoche oder den Vormonat: als Diagramm, als Kennzahlen und als Tabelle.
Sie liest die [Tageswerte](#speicherung), die 10 Jahre erhalten bleiben.

- Ein **Zähler** (Strom, Wasser, Gas) zeigt den Verbrauch: um wie viel der Stand an jedem Tag gestiegen ist. Ein Zähler,
  der neu beginnt, jeden Tag oder weil das Gerät getauscht wurde, wird berücksichtigt.
- **Lichter, Fenster, Bewegung** und alles, was an oder aus ist, zeigt, wie lange es an oder offen war.
- **Alle anderen Zahlen** (Temperatur, Feuchte, Leistung) zeigen den Tagesmittelwert mit dem niedrigsten und dem höchsten
  Wert.

Was ein Datenpunkt ist, wird an Einheit, Rolle und Verlauf erkannt; mit den Knöpfen über dem Diagramm wählt man etwas
anderes. Der Unterschied zählt nur die Tage, die beide Zeiträume haben, ein laufender Monat wird also nicht mit einem
ganzen verglichen. Ein Tag zählt, wenn er vorbei ist. Eine Woche wird mit der Woche 52 Wochen zuvor verglichen, so steht
Montag neben Montag.

Daten gibt es ab der ersten Aufzeichnung. Bis ein Jahr vergangen ist, wird mit der Vorwoche oder dem Vormonat verglichen.

```js
const { days, unit, kind } = await sendToAsync('recorder.0', 'getDailyValues', {
    id: 'shelly.0.em.total',
    start: '2026-12-01',       // Standard: 30 Tage
    end: '2026-12-31',         // Standard und höchstens: gestern
});
// days: [{ day: '2026-12-01', min, max, avg, last, use, on, changes, hours }], Tage ohne Daten fehlen
// use:  Anstieg des Zählerstands, on: Sekunden im aktiven Zustand, hours: aufgezeichnete Stunden (24: ganzer Tag)
// gap:  nur nach Tagen ohne Daten: use gilt für so viele Tage
// kind: 'counter', 'duration' oder 'level'
```

## Anwesenheitssimulation

Solange niemand zu Hause ist, spielt die Instanz das Schalten von Lichtern und Rollläden eines
aufgezeichneten Tages nach, an dem jemand zu Hause war. Aktiviert wird sie im Reiter
"Anwesenheitssimulation" der Instanzeinstellungen.

- **Start und Stopp**: ein Datenpunkt, der Abwesenheit meldet (z. B. `0_userdata.0.away` oder eine
  scharf geschaltete Alarmanlage; "Der Datenpunkt meldet Anwesenheit" für einen Datenpunkt, der zu
  Hause `true` ist), oder `recorder.0.simulation.enabled` von Hand, aus einem Skript oder einer vis.
  Das Ende der Abwesenheit stoppt die Simulation sofort: Nichts wird nachgeholt, und die Lichter und
  Medien, die sie eingeschaltet hat, werden ausgeschaltet.
- **Was abgespielt wird**: zufällig einer der gleichen Wochentage 1 bis 4 Wochen zurück, an dem
  Lichter oder Rollläden mindestens 3-mal geschaltet wurden; gibt es keinen, ein anderer Tag mit
  Anwesenheit. Ein simulierter Tag läuft von Mittag bis Mittag, sodass der Abend und das Ausschalten
  in der Nacht vom selben aufgezeichneten Tag stammen.
- **Wer geschaltet hat**: nur Personen - Befehle aus Bedienoberflächen (admin, vis, Apps,
  Sprachassistenten, Telegram ...) und Wandschalter (eine von einem Gerät gemeldete Änderung ohne
  vorherigen Befehl). Skripte laufen ohnehin weiter; ihr Schalten wird nur auf Wunsch abgespielt. Die
  Befehle der Simulation selbst zählen nie.
- **Zeitversatz**: jede Gruppe von Schaltvorgängen zufällig um bis zu ±15 Minuten; Nachmittag und
  Abend zusätzlich um den Unterschied der Sonnenuntergänge (Koordinaten aus den Systemeinstellungen).
- **Was geschaltet wird**: Lichter (an/aus, Helligkeit) und Rollläden (Position), optional Medien
  an/aus. Heizung, Schlösser, Türen, Tore, Steckdosen, Ventile, Alarme und schreibgeschützte
  Datenpunkte werden nie geschaltet, egal was die Einstellungen sagen.
- **Test**: "Nur loggen, nichts schalten" schreibt jeden geplanten Schaltvorgang ins Log. Der Reiter
  zeigt den Plan für heute (auch vor dem Speichern der Einstellungen),
  `sendTo('recorder.0', 'getSimulationPlan', {})` liefert ihn als Daten.

`recorder.0.simulation.sourceDay`, `nextAction` und `lastAction` zeigen, was die Simulation tut. Eine
laufende Simulation läuft nach einem Neustart der Instanz weiter.

## Anomalieerkennung

Für jeden aufgezeichneten Datenpunkt lernt die Instanz, was in jeder Stunde der Woche üblich ist, und
meldet, was nicht dazu passt. Die Statistik wird immer gesammelt (auch bei abgeschalteter Erkennung,
8 Wochen lang aufbewahrt); ein Profil wird nach einer Lernphase von 14 Tagen verwendet. Die Regeln
werden im Reiter "Anomalien" der Instanzeinstellungen aktiviert und eingestellt.

Beim ersten Start wird die Statistik der vorhandenen Aufzeichnung (bis zu 8 Wochen) im Hintergrund
berechnet; mit 14 Tagen Aufzeichnung arbeiten die Regeln also sofort. Nur "Stiller Sensor" und
"Rasender Datenpunkt" brauchen die gezählten Aktualisierungen, die die Aufzeichnung nicht enthält:
Sie starten nach 7 Tagen.

| Regel                          | Meldet                                                                                                                                       | Standard               |
|--------------------------------|----------------------------------------------------------------------------------------------------------------------------------------------|------------------------|
| Ungewöhnlicher Wert            | eine Temperatur, eine Leistung ... weit weg vom üblichen Wert dieser Wochenstunde (z-Wert) und außerhalb von allem, was zu dieser Zeit vorkam | z > 3 für 30 min       |
| Seltene Aktivität              | eine Tür, ein Fenster, Bewegung oder ein Licht in einer Stunde, in der das kaum je vorkommt (die Haustür um 3 Uhr nachts)                     | < 2 % der Wochen       |
| Stiller Sensor                 | keine Aktualisierung für das 4-Fache des üblichen Abstands                                                                                   | mindestens 6 h         |
| Ungewöhnlich lange offen/an    | Fenster, Türen und Lichter, verglichen mit der üblichen Dauer (95. Perzentil)                                                                | 1,5-fach               |
| Fenster offen bei Kälte        | ein Fenster oder eine Tür offen, während es draußen kalt ist                                                                                 | < 5 °C für 30 min      |
| Rasender Datenpunkt            | weit mehr Änderungen pro Stunde als üblich oder gedrosselt durch das Burst-Limit (ein defekter Sensor)                                       | 10-fach                |

- **Abwesenheit**: Solange der Abwesenheits-Datenpunkt aus dem Reiter "Anwesenheitssimulation"
  Abwesenheit meldet, wird jede Bewegung und jedes Öffnen einer Tür oder eines Fensters gemeldet.
- **Außentemperatur**: der eingestellte Datenpunkt, sonst eine aufgezeichnete aktuelle
  Wettertemperatur.
- **Ausnahmen von "Fenster offen bei Kälte"**: Einzelne Fenster und Türen oder ganze Räume lassen sich
  ausnehmen oder bekommen eine eigene Temperatur und Dauer, z. B. das Schlafzimmerfenster, das jede Nacht
  offen ist. Ein Fenster hat Vorrang vor seinem Raum.
- **Ruhezeit**: höchstens eine Meldung pro Datenpunkt und Regel innerhalb von 12 Stunden. Ein Zustand
  (Fenster bei Kälte, stiller Sensor ...) endet von selbst, wenn er nicht mehr zutrifft.
- **Ausgabe**: `recorder.0.anomaly.active`, `count`, `list` (JSON) und `last`; eine
  ioBroker-Benachrichtigung (im Admin angezeigt, vom Adapter notification-manager weitergeleitet) und
  optional eine Nachricht an eine Instanz wie `telegram.0` oder `pushover.0`.
  `recorder.0.anomaly.ack` bestätigt alle offenen Anomalien.
- **Nachrichten**: `getAnomalies` (`{ start, end, open }`), `getProfile` (`{ id }`: die 168 Stunden
  der Woche mit Mittelwert, Abweichung, Minimum, Maximum und Anteil der Aktivität), `ackAnomaly`
  (`{ id }`, ohne `id`: alle).

## Für KI-Agenten

`sendTo('recorder.0', 'help', {})` antwortet mit `{ help: '...' }`: einem Text für einen KI-Agenten (z. B.
ioBroker.pi-agent oder den MCP-Server mit `send_to`), der alle Nachrichten mit ihren Filtern und Antworten, die
Datenpunkte und den Umgang mit dem Benutzer beschreibt (Namen und Räume statt IDs, Filter statt des ganzen Hauses,
Änderungen nur auf Wunsch). Der Text ist englisch. Eine unbekannte Nachricht antwortet mit `{ error, commands }`,
der Liste aller Nachrichten.

## Unterschied zu `history`, `sql` und `influxdb`

|                          | recorder                                                                                                                                                                                                 | `history`, `sql`, `influxdb`                                                                   |
|--------------------------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|------------------------------------------------------------------------------------------------|
| Welche Datenpunkte       | automatisch nach ihrer Bedeutung ausgewählt (Type-Detector, Enums, Rollen), dazu Regeln und Ausnahmen pro Datenpunkt                                                                                     | nur Datenpunkte mit Einstellungen in `common.custom`, einzeln konfiguriert                     |
| Was gespeichert wird     | gefiltert nach Rolle (Totband, Mindestabstand, Heartbeat); hochfrequente Zahlen als 5-Minuten-Werte (Minimum, Maximum, Mittelwert, letzter Wert)                                                         | pro Datenpunkt konfiguriert (Entprellen, nur Änderungen ...)                                   |
| Wie lange                | 1, 7, 30 oder 90 Tage Rohdaten für alle Datenpunkte; Tageswerte für 10 Jahre                                                                                                                            | pro Datenpunkt konfiguriert, auch unbegrenzt                                                   |
| Wer geschaltet hat       | jede Änderung mit `from` und `user`, eingeordnet als Benutzer, Skript, Adapter oder System; genutzt von Journal, Wiedergabe und Simulation                                                              | die Quelle wird nicht ausgewertet                                                              |
| Alle Datenpunkte zu T    | eine Abfrage, beantwortet aus stündlichen Keyframes in Millisekunden (`getSnapshot`)                                                                                                                     | ein `getHistory` pro Datenpunkt                                                                |
| Diagramme und Skripte    | `getHistory` mit denselben Optionen und derselben Aggregation (`@iobroker/aggregate`); echarts ab 6.3.0 listet alle aufgezeichneten Datenpunkte, der Objektbrowser im Admin nur die mit Eintrag in `common.custom` | Objektbrowser im Admin, echarts, Skripte                                                       |
| Schreiben                | nur lesen: kein `storeState`, kein Ändern oder Löschen von Werten; `q` wird nicht gespeichert                                                                                                            | `storeState`, Ändern und Löschen von Werten (je nach Adapter)                                  |
| Datenbank                | SQLite-Dateien im Datenverzeichnis der Instanz, eine pro Woche; kein Server                                                                                                                              | `history`: JSON-Dateien; `sql`: ein Datenbankserver oder SQLite; `influxdb`: ein InfluxDB-Server |
| Darüber hinaus           | Zeitreise, Abläufe mit Kosten, Jahresvergleich, Anwesenheitssimulation, Anomalieerkennung                                                                                                                | -                                                                                                |

Der Recorder läuft neben ihnen. Langzeitarchive in voller Auflösung bleiben Aufgabe von `influxdb`
und `sql`.

## Speicherung

SQLite im Datenverzeichnis der Instanz (`iobroker-data/recorder.0/`):

- `meta.sqlite`: Stammdaten der aufgezeichneten Datenpunkte, Quellen, Statistik
- `runs.sqlite`: die Abläufe der Geräte, dauerhaft
- `ev-YYYY-Www.sqlite`: Änderungen und Keyframes einer ISO-Woche (UTC)

Änderungen werden im Speicher gesammelt und alle 30 Sekunden in einer Transaktion geschrieben
(WAL-Modus), das schont SD-Karten. Die Aufbewahrung löscht täglich um 03:30 ganze Wochendateien.

Für jeden aufgezeichneten Datenpunkt behält `meta.sqlite` 10 Jahre lang eine Zeile pro Tag: Minimum, Maximum,
Mittelwert, letzter Wert (z. B. der Stand eines Zählers), Einschaltdauer und Anzahl der Änderungen. Die Seite
[Vergleich](#vergleich-mehr-oder-weniger-als-vorher) zeigt sie.

Benötigt Node.js 22.22.2 oder neuer (`node:sqlite`, kein natives Modul).

## Redundantes Paar von js-controller

In einem [redundanten Paar](https://github.com/ioBroker/ioBroker.js-controller/blob/master/doc/redundancy.md)
läuft die Instanz auf beiden Hosts (Modus `warm`), und jede zeichnet alles in ihre eigenen Dateien auf. So
fehlt nichts, wenn der Master ausfällt, und die Dateien werden nie kopiert, während sie geschrieben werden.

- js-controller hält beide Aufzeichnungen gleich: War ein Host aus, holt sich seine Instanz die Änderungen,
  5-Minuten-Werte, Keyframes, Statistik, Anomalien und Abläufe dieser Zeit vom anderen Host, sobald beide da
  sind. Beim ersten Mal holt sie alles.
- Anwesenheitssimulation, Wiedergabe, Spiegel-Datenpunkte und Benachrichtigungen gibt es nur auf dem Master.
  Nach einer Übernahme setzt der neue Master eine laufende Anwesenheitssimulation fort. Eine Wiedergabe endet.
- Eine Anomalie wird auf beiden Hosts quittiert, und beide berechnen die Abläufe neu.
- Bis zu einer Stunde nach dem Start eines Hosts fehlt ihm die Statistik dieser Stunde. Sie kommt danach vom
  anderen.

Im Modus `cold` läuft die Instanz nur auf dem Master, und js-controller kopiert die Dateien. Die Kopie einer
Datenbank, die gerade geschrieben wird, kann beschädigt sein. Deshalb sollte `warm` bleiben.
