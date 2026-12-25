import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    Alert,
    Autocomplete,
    Box,
    Button,
    Checkbox,
    IconButton,
    LinearProgress,
    MenuItem,
    Paper,
    Select,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from '@mui/material';
import { DonutLarge, ExpandMore, KeyboardArrowRight, Refresh } from '@mui/icons-material';
import { I18n } from '@iobroker/gui-components';

import type { RecorderApi, RunDevicesAnswer, RunEntry, RunGroup, RunGroupBy, RunsAnswer, RunSums } from '../api';
import {
    CATEGORY_LABELS,
    compareText,
    DAY,
    formatDate,
    formatDuration,
    formatEnergy,
    formatMoney,
    formatPower,
    formatShort,
    formatTime,
    MINUTE,
    SECOND,
} from '../format';
import { Donut, type DonutItem } from './Donut';

const PERIODS = ['today', 'yesterday', '7d', '30d', 'month', 'lastMonth', 'year', 'custom'] as const;
type Period = (typeof PERIODS)[number];
const PERIOD_LABELS: Record<Period, string> = {
    today: 'Today',
    yesterday: 'Yesterday',
    '7d': 'Last 7 days',
    '30d': 'Last 30 days',
    month: 'This month',
    lastMonth: 'Last month',
    year: 'This year',
    custom: 'From - to',
};
const GROUPS: { key: RunGroupBy | 'none'; label: string }[] = [
    { key: 'func', label: 'Function' },
    { key: 'room', label: 'Room' },
    { key: 'device', label: 'Device' },
    { key: 'day', label: 'Day' },
    { key: 'none', label: 'List' },
];
/** The sums count all runs; more single runs than this are not loaded */
const LIMIT = 3000;
/** Rows drawn per group before "show more" */
const PAGE = 100;
const STORAGE_KEY = 'recorder.runs';
const METRICS = ['energy', 'cost', 'duration'] as const;
type Metric = (typeof METRICS)[number];
const METRIC_LABELS: Record<Metric, string> = { energy: 'Energy', cost: 'Costs', duration: 'Duration' };

interface View {
    period: Period;
    /** Days for the period "custom", as "2026-12-25" */
    from: string;
    to: string;
    rooms: string[];
    funcs: string[];
    /** IDs */
    devices: string[];
    groupBy: RunGroupBy | 'none';
    /** Show the donut */
    donut: boolean;
    /** What the donut compares */
    metric: Metric;
}

function dayText(ts: number): string {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight of "2026-12-25" */
function dayStart(day: string, plusDays = 0): number {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date + plusDays).getTime();
}

function loadView(): View {
    const today = dayText(Date.now());
    const view: View = {
        period: '7d',
        from: today,
        to: today,
        rooms: [],
        funcs: [],
        devices: [],
        groupBy: 'func',
        donut: true,
        metric: 'energy',
    };
    try {
        const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}') as Partial<View>;
        if (stored.period && PERIODS.includes(stored.period)) {
            view.period = stored.period;
        }
        if (GROUPS.some(g => g.key === stored.groupBy)) {
            view.groupBy = stored.groupBy!;
        }
        if (METRICS.some(m => m === stored.metric)) {
            view.metric = stored.metric!;
        }
        view.donut = stored.donut !== false;
        for (const key of ['rooms', 'funcs', 'devices'] as const) {
            if (Array.isArray(stored[key])) {
                view[key] = stored[key];
            }
        }
        for (const key of ['from', 'to'] as const) {
            if (/^\d{4}-\d\d-\d\d$/.test(stored[key] || '')) {
                view[key] = stored[key]!;
            }
        }
    } catch {
        // the defaults
    }
    return view;
}

/** The period in ms; the end is not included */
function rangeOf(view: View): { start: number; end: number } {
    const now = new Date();
    const today = dayText(now.getTime());
    const tomorrow = dayStart(today, 1);
    switch (view.period) {
        case 'today':
            return { start: dayStart(today), end: tomorrow };
        case 'yesterday':
            return { start: dayStart(today, -1), end: dayStart(today) };
        case '30d':
            return { start: dayStart(today, -29), end: tomorrow };
        case 'month':
            return { start: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), end: tomorrow };
        case 'lastMonth':
            return {
                start: new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(),
                end: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
            };
        case 'year':
            return { start: new Date(now.getFullYear(), 0, 1).getTime(), end: tomorrow };
        case 'custom': {
            const [from, to] = view.from <= view.to ? [view.from, view.to] : [view.to, view.from];
            return { start: dayStart(from), end: dayStart(to, 1) };
        }
        default:
            return { start: dayStart(today, -6), end: tomorrow };
    }
}

function names(list: string | null): string[] {
    return (list || '')
        .split(',')
        .map(name => name.trim())
        .filter(Boolean);
}

/** True if a run belongs to a group, like `groupKeys` of the adapter */
function inGroup(run: RunEntry, groupBy: RunGroupBy, key: string): boolean {
    switch (groupBy) {
        case 'day':
            return dayText(run.start) === key;
        case 'device':
            return run.device === key;
        case 'category':
            return (run.category || '') === key;
        default: {
            const own = names(groupBy === 'room' ? run.room : run.func);
            return key ? own.includes(key) : !own.length;
        }
    }
}

const TABLE_SX = {
    width: '100%',
    borderCollapse: 'collapse',
    typography: 'body2',
    '& th, & td': { px: 1, py: 0.5, textAlign: 'left', verticalAlign: 'top' },
    '& th': {
        position: 'sticky',
        top: 0,
        zIndex: 1,
        bgcolor: 'background.paper',
        color: 'text.secondary',
        fontWeight: 500,
        whiteSpace: 'nowrap',
    },
    '& .r-num': { textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
    '& .r-time': { whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
    '& .r-group': { cursor: 'pointer', borderTop: 1, borderColor: 'divider', '&:hover': { bgcolor: 'action.hover' } },
    '& .r-group td': { fontWeight: 600, py: 1 },
    '& .r-group svg': { verticalAlign: 'middle', mr: 0.5 },
    '& .r-run': { '&:hover': { bgcolor: 'action.hover' } },
    '& .r-sub': { color: 'text.secondary' },
    // the share of the group in the energy (or the time): one color, the numbers are next to it
    '& .r-bar': { height: 6, borderRadius: '0 4px 4px 0', bgcolor: 'primary.main', mt: 0.5, minWidth: '2px' },
} as const;

function groupTitle(group: RunGroup, groupBy: RunGroupBy): string {
    if (groupBy === 'day') {
        return formatDate(dayStart(group.key));
    }
    if (groupBy === 'category') {
        return CATEGORY_LABELS[group.key] ? I18n.t(CATEGORY_LABELS[group.key]) : group.key;
    }
    return group.name || I18n.t(groupBy === 'room' ? 'Without a room' : 'Without a function');
}

function countText(sums: RunSums): string {
    return sums.running ? `${sums.count} (${I18n.t('%s running', sums.running)})` : String(sums.count);
}

function RunRow(props: { run: RunEntry; currency: string; withDay: boolean }): React.JSX.Element {
    const { run, currency, withDay } = props;
    const sameDay = run.end !== null && dayText(run.start) === dayText(run.end);
    const about = run.approx || run.estimated ? '≈ ' : '';
    const hints = [
        run.maxPower === null ? '' : I18n.t('Highest power: %s', formatPower(run.maxPower)),
        run.estimated ? I18n.t('Estimated by powerprint from the power of the whole house') : '',
    ].filter(Boolean);
    return (
        <tr
            className="r-run"
            title={run.device}
        >
            <td>
                {run.name}
                <div className="r-sub">{[run.room, run.func].filter(Boolean).join(' · ')}</div>
            </td>
            <td
                className="r-time"
                title={run.approx ? I18n.t('Computed from the recording, exact to about 5 minutes') : undefined}
            >
                {withDay ? formatShort(run.start) : formatTime(run.start)}
                {' – '}
                {run.end === null ? <b>{I18n.t('running')}</b> : sameDay ? formatTime(run.end) : formatShort(run.end)}
                {run.continued ? <div className="r-sub">{I18n.t('continued from the day before')}</div> : null}
            </td>
            <td className="r-num">{formatDuration(run.duration)}</td>
            <td
                className="r-num"
                title={hints.join('\n') || undefined}
            >
                {run.energy === null ? '' : about + formatEnergy(run.energy)}
            </td>
            <td className="r-num">{run.cost === null ? '' : about + formatMoney(run.cost, currency)}</td>
        </tr>
    );
}

function Tile(props: { label: string; value: string; hint?: string }): React.JSX.Element {
    return (
        <Paper
            variant="outlined"
            sx={{ px: 2, py: 1, minWidth: 130 }}
        >
            <Typography
                variant="caption"
                color="text.secondary"
            >
                {props.label}
            </Typography>
            <Typography
                variant="h6"
                sx={{ lineHeight: 1.2 }}
            >
                {props.value}
            </Typography>
            {props.hint ? (
                <Typography
                    variant="caption"
                    color="text.secondary"
                >
                    {props.hint}
                </Typography>
            ) : null}
        </Paper>
    );
}

interface Option {
    key: string;
    label: string;
}

/** Selection of several rooms, functions or devices; nothing selected means all */
function MultiSelect(props: {
    label: string;
    options: Option[];
    value: string[];
    onChange: (value: string[]) => void;
}): React.JSX.Element {
    const { options, value } = props;
    // also names that do not exist anymore: they can be removed
    const known = new Map(options.map(o => [o.key, o]));
    return (
        <Autocomplete
            multiple
            size="small"
            disableCloseOnSelect
            limitTags={2}
            options={options}
            value={value.map(key => known.get(key) ?? { key, label: key })}
            getOptionLabel={o => o.label}
            getOptionKey={o => o.key}
            isOptionEqualToValue={(a, b) => a.key === b.key}
            noOptionsText={I18n.t('Nothing found')}
            onChange={(_e, selected) => props.onChange(selected.map(o => o.key))}
            renderOption={(optionProps, option, { selected }) => {
                const { key, ...rest } = optionProps;
                return (
                    <li
                        key={key}
                        {...rest}
                    >
                        <Checkbox
                            size="small"
                            checked={selected}
                            sx={{ mr: 1, p: 0 }}
                        />
                        {option.label}
                    </li>
                );
            }}
            renderInput={params => (
                <TextField
                    {...params}
                    label={props.label}
                    placeholder={value.length ? undefined : I18n.t('All')}
                    slotProps={{ ...params.slotProps, inputLabel: { ...params.slotProps.inputLabel, shrink: true } }}
                />
            )}
            sx={{ minWidth: 220, maxWidth: 460, flexGrow: 1 }}
        />
    );
}

/** When which device ran, for how long and what it needed, grouped by function, room, device or day */
export function Runs(props: { api: RecorderApi; visible: boolean }): React.JSX.Element {
    const { api, visible } = props;
    const [view, setView] = useState<View>(loadView);
    const [answer, setAnswer] = useState<{ data: RunsAnswer; groupBy: View['groupBy'] } | null>(null);
    const [info, setInfo] = useState<RunDevicesAnswer | null>(null);
    const [open, setOpen] = useState<Set<string>>(new Set());
    const [shown, setShown] = useState<Record<string, number>>({});
    const [error, setError] = useState('');
    const seq = useRef(0);
    const table = useRef<HTMLDivElement>(null);

    const load = useCallback((): void => {
        const current = ++seq.current;
        const { start, end } = rangeOf(view);
        Promise.all([
            api.runs({
                start,
                end: end - 1,
                room: view.rooms.length ? view.rooms : undefined,
                func: view.funcs.length ? view.funcs : undefined,
                device: view.devices.length ? view.devices : undefined,
                groupBy: view.groupBy === 'none' ? undefined : view.groupBy,
                limit: LIMIT,
            }),
            api.runDevices(),
        ])
            .then(([data, devices]) => {
                if (current === seq.current) {
                    setAnswer({ data, groupBy: view.groupBy });
                    setInfo(devices);
                    setError('');
                }
            })
            .catch((e: unknown) => {
                if (current === seq.current) {
                    setError(e instanceof Error ? e.message : String(e));
                }
            });
    }, [api, view]);

    useEffect(() => {
        if (visible) {
            load();
        }
    }, [load, visible]);

    // running devices go on; the runs of the past appear while they are computed
    const busy = !!info?.busy;
    useEffect(() => {
        if (!visible) {
            return undefined;
        }
        const timer = setInterval(load, busy ? 3 * SECOND : MINUTE);
        return () => clearInterval(timer);
    }, [load, visible, busy]);

    const change = (part: Partial<View>): void => {
        const next = { ...view, ...part };
        setView(next);
        setShown({});
        if (part.groupBy) {
            setOpen(new Set());
        }
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    };

    const options = useMemo(() => {
        const rooms = new Set<string>();
        const funcs = new Set<string>();
        for (const device of info?.devices ?? []) {
            names(device.room).forEach(name => rooms.add(name));
            names(device.func).forEach(name => funcs.add(name));
        }
        const toOptions = (set: Set<string>): Option[] =>
            [...set].sort(compareText).map(name => ({ key: name, label: name }));
        return {
            rooms: toOptions(rooms),
            funcs: toOptions(funcs),
            devices: (info?.devices ?? [])
                .map(d => ({ key: d.device, label: d.room ? `${d.name} (${d.room})` : d.name }))
                .sort((a, b) => compareText(a.label, b.label)),
        };
    }, [info]);

    const data = answer?.data;
    const groupBy = answer?.groupBy ?? 'none';
    const currency = data?.currency ?? '';
    const byEnergy = !!data?.total.energy;
    const biggest = Math.max(...(data?.groups ?? []).map(g => (byEnergy ? (g.energy ?? 0) : g.duration)), 0);
    // what was not measured or has no price cannot be compared
    const metrics = METRICS.filter(m => m === 'duration' || !!data?.total[m]);
    const metric = metrics.includes(view.metric) ? view.metric : metrics[0];
    const formatMetric = (value: number): string =>
        metric === 'energy'
            ? formatEnergy(value)
            : metric === 'cost'
              ? formatMoney(value, currency)
              : formatDuration(value);
    // the days are a time line and no parts of a whole
    const withDonut = groupBy !== 'none' && groupBy !== 'day';
    const parts: DonutItem[] =
        withDonut && data?.groups
            ? data.groups.map(g => ({ key: g.key, name: groupTitle(g, groupBy), value: g[metric] ?? 0 }))
            : [];
    const showDonut = view.donut && parts.filter(part => part.value > 0).length > 1;
    const range = rangeOf(view);
    const oneDay = range.end - range.start <= DAY + 60 * MINUTE;

    /** Opens a group in the table */
    const showGroup = (key: string): void => {
        setOpen(new Set(open).add(key));
        const rows = table.current?.querySelectorAll<HTMLElement>('.r-group') ?? [];
        [...rows].find(row => row.dataset.group === key)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    };

    const renderRuns = (runs: RunEntry[], key: string, withDay: boolean): React.JSX.Element[] => {
        const count = shown[key] ?? PAGE;
        const rows = runs.slice(0, count).map(run => (
            <RunRow
                key={`${key}|${run.device}|${run.start}`}
                run={run}
                currency={currency}
                withDay={withDay}
            />
        ));
        if (runs.length > count) {
            rows.push(
                <tr key={`${key}|more`}>
                    <td colSpan={5}>
                        <Button
                            size="small"
                            onClick={() => setShown({ ...shown, [key]: count + 5 * PAGE })}
                        >
                            {I18n.t('Show more (%s)', runs.length - count)}
                        </Button>
                    </td>
                </tr>,
            );
        }
        return rows;
    };

    const renderGroup = (group: RunGroup, by: RunGroupBy): React.JSX.Element => {
        const expanded = open.has(group.key);
        const toggle = (): void => {
            const next = new Set(open);
            if (!next.delete(group.key)) {
                next.add(group.key);
            }
            setOpen(next);
        };
        const share = biggest ? (byEnergy ? (group.energy ?? 0) : group.duration) / biggest : 0;
        return (
            <React.Fragment key={`group|${group.key}`}>
                <tr
                    className="r-group"
                    data-group={group.key}
                    onClick={toggle}
                >
                    <td>
                        <Box
                            component="span"
                            role="button"
                            tabIndex={0}
                            aria-expanded={expanded}
                            onKeyDown={(e: React.KeyboardEvent) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    toggle();
                                }
                            }}
                        >
                            {expanded ? <ExpandMore fontSize="small" /> : <KeyboardArrowRight fontSize="small" />}
                            {groupTitle(group, by)}
                        </Box>
                        {share > 0 ? (
                            <div
                                className="r-bar"
                                style={{ width: `${Math.max(1, share * 100)}%` }}
                            />
                        ) : null}
                    </td>
                    <td>{countText(group)}</td>
                    <td className="r-num">{formatDuration(group.duration)}</td>
                    <td className="r-num">{group.energy === null ? '' : formatEnergy(group.energy)}</td>
                    <td className="r-num">{group.cost === null ? '' : formatMoney(group.cost, currency)}</td>
                </tr>
                {expanded && data
                    ? renderRuns(
                          data.runs.filter(run => inGroup(run, by, group.key)),
                          group.key,
                          by !== 'day' && !oneDay,
                      )
                    : null}
            </React.Fragment>
        );
    };

    return (
        <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', p: 1.5, gap: 1.5, overflow: 'auto' }}>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
                <Select
                    size="small"
                    value={view.period}
                    onChange={e => change({ period: e.target.value })}
                    sx={{ minWidth: 150 }}
                >
                    {PERIODS.map(p => (
                        <MenuItem
                            key={p}
                            value={p}
                        >
                            {I18n.t(PERIOD_LABELS[p])}
                        </MenuItem>
                    ))}
                </Select>
                {view.period === 'custom'
                    ? (['from', 'to'] as const).map(key => (
                          <TextField
                              key={key}
                              size="small"
                              type="date"
                              label={I18n.t(key === 'from' ? 'From' : 'To')}
                              value={view[key]}
                              slotProps={{ inputLabel: { shrink: true } }}
                              onChange={e => e.target.value && change({ [key]: e.target.value })}
                          />
                      ))
                    : null}
                <MultiSelect
                    label={I18n.t('Functions')}
                    options={options.funcs}
                    value={view.funcs}
                    onChange={funcs => change({ funcs })}
                />
                <MultiSelect
                    label={I18n.t('Rooms')}
                    options={options.rooms}
                    value={view.rooms}
                    onChange={rooms => change({ rooms })}
                />
                <MultiSelect
                    label={I18n.t('Devices')}
                    options={options.devices}
                    value={view.devices}
                    onChange={devices => change({ devices })}
                />
            </Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
                <Typography
                    variant="body2"
                    color="text.secondary"
                >
                    {I18n.t('Group by')}
                </Typography>
                <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={view.groupBy}
                    onChange={(_e, value: View['groupBy'] | null) => value && change({ groupBy: value })}
                >
                    {GROUPS.map(g => (
                        <ToggleButton
                            key={g.key}
                            value={g.key}
                        >
                            {I18n.t(g.label)}
                        </ToggleButton>
                    ))}
                </ToggleButtonGroup>
                {withDonut ? (
                    <Tooltip title={I18n.t('Show the shares as a donut')}>
                        <ToggleButton
                            size="small"
                            value="donut"
                            selected={view.donut}
                            aria-label={I18n.t('Show the shares as a donut')}
                            onChange={() => change({ donut: !view.donut })}
                        >
                            <DonutLarge fontSize="small" />
                        </ToggleButton>
                    </Tooltip>
                ) : null}
                <Tooltip title={I18n.t('Refresh')}>
                    <IconButton onClick={load}>
                        <Refresh />
                    </IconButton>
                </Tooltip>
            </Box>
            <Box sx={{ height: 4, my: -1 }}>{!data && !error ? <LinearProgress /> : null}</Box>

            {data ? (
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, flexShrink: 0 }}>
                    <Box
                        sx={{
                            display: 'grid',
                            gap: 1.5,
                            flex: showDonut ? '1 1 280px' : '0 1 auto',
                            // next to the donut two by two, else in one row
                            gridTemplateColumns: {
                                xs: 'repeat(2, minmax(0, 1fr))',
                                sm: showDonut ? 'repeat(2, minmax(0, 1fr))' : 'repeat(4, auto)',
                            },
                        }}
                    >
                        <Tile
                            label={I18n.t('Runs')}
                            value={String(data.total.count)}
                            hint={data.total.running ? I18n.t('%s running', data.total.running) : undefined}
                        />
                        <Tile
                            label={I18n.t('Total time')}
                            value={formatDuration(data.total.duration)}
                        />
                        <Tile
                            label={I18n.t('Energy')}
                            value={data.total.energy === null ? '–' : formatEnergy(data.total.energy)}
                        />
                        <Tile
                            label={I18n.t('Costs')}
                            value={data.total.cost === null ? '–' : formatMoney(data.total.cost, currency)}
                            hint={info && !info.price ? I18n.t('No price in the settings') : undefined}
                        />
                    </Box>
                    {showDonut ? (
                        <Donut
                            items={parts}
                            total={data.total[metric] ?? 0}
                            format={formatMetric}
                            onSelect={showGroup}
                            header={
                                <ToggleButtonGroup
                                    size="small"
                                    exclusive
                                    value={metric}
                                    onChange={(_e, value: Metric | null) => value && change({ metric: value })}
                                >
                                    {metrics.map(m => (
                                        <ToggleButton
                                            key={m}
                                            value={m}
                                            sx={{ py: 0.25 }}
                                        >
                                            {I18n.t(METRIC_LABELS[m])}
                                        </ToggleButton>
                                    ))}
                                </ToggleButtonGroup>
                            }
                        />
                    ) : null}
                </Box>
            ) : null}

            {busy ? (
                <Alert severity="info">{I18n.t('The runs of the past are being computed from the recording.')}</Alert>
            ) : null}
            {error ? (
                <Alert
                    severity="error"
                    onClose={() => setError('')}
                >
                    {error}
                </Alert>
            ) : null}
            {data?.more ? (
                <Alert severity="info">
                    {I18n.t('Only the newest %s runs are listed; the sums count all of them.', data.runs.length)}
                </Alert>
            ) : null}

            <Paper
                ref={table}
                variant="outlined"
                sx={{ flex: '1 0 0', minHeight: 360, overflow: 'auto' }}
            >
                {data && !data.runs.length ? (
                    <Typography
                        color="text.secondary"
                        sx={{ p: 2 }}
                    >
                        {info && !info.devices.length && !busy
                            ? I18n.t('No devices with runs: assign rooms or functions to the devices.')
                            : I18n.t('Nothing ran in this period.')}
                    </Typography>
                ) : null}
                {data?.runs.length ? (
                    <Box
                        component="table"
                        sx={TABLE_SX}
                    >
                        <thead>
                            <tr>
                                <th>
                                    {I18n.t(GROUPS.find(g => g.key === groupBy && g.key !== 'none')?.label ?? 'Device')}
                                </th>
                                <th>{I18n.t(groupBy === 'none' ? 'Time' : 'Runs')}</th>
                                <th className="r-num">{I18n.t('Duration')}</th>
                                <th className="r-num">{I18n.t('Energy')}</th>
                                <th className="r-num">{I18n.t('Costs')}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {groupBy === 'none' || !data.groups
                                ? renderRuns(data.runs, 'all', !oneDay)
                                : data.groups.map(group => renderGroup(group, groupBy))}
                        </tbody>
                    </Box>
                ) : null}
            </Paper>
        </Box>
    );
}
