import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    Alert,
    Box,
    IconButton,
    InputAdornment,
    LinearProgress,
    MenuItem,
    Paper,
    Select,
    TextField,
    Tooltip,
    Typography,
} from '@mui/material';
import {
    ArrowDownward,
    ArrowUpward,
    ChevronLeft,
    ChevronRight,
    Close,
    FileDownload,
    Refresh,
    Search,
} from '@mui/icons-material';
import { I18n } from '@iobroker/gui-components';

import type { DatapointInfo, RawEntriesAnswer, RawEntry, RecorderApi } from '../api';
import { compareText, formatNumber, formatSource, formatTimestamp } from '../format';
import { TABLE_SX } from './common';
import { ExportDialog } from './ExportDialog';

const STORAGE_KEY = 'recorder.data';
const PAGE_SIZES = [50, 100, 500, 1000];

interface View {
    /** ID of the datapoint */
    id: string;
    /** Values of `<input type="datetime-local">`; empty: no limit */
    start: string;
    end: string;
    sort: 'asc' | 'desc';
    size: number;
    page: number;
}

function loadView(): View {
    const view: View = { id: '', start: '', end: '', sort: 'desc', size: 100, page: 0 };
    try {
        // the period is not kept: later it would hide the new values
        const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}') as Partial<View>;
        view.id = typeof stored.id === 'string' ? stored.id : '';
        view.sort = stored.sort === 'asc' ? 'asc' : 'desc';
        view.size = PAGE_SIZES.find(size => size === stored.size) ?? view.size;
    } catch {
        // the defaults
    }
    return view;
}

/** Local time of an input field in ms */
function toTime(value: string): number | undefined {
    const ts = value ? new Date(value).getTime() : NaN;
    return Number.isNaN(ts) ? undefined : ts;
}

const LIST_SX = {
    overflowY: 'auto',
    flexGrow: 1,
    minHeight: 0,
    typography: 'body2',
    '& .d-item': {
        display: 'block',
        width: '100%',
        px: 1.5,
        py: 0.75,
        border: 0,
        bgcolor: 'transparent',
        color: 'inherit',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        // only the visible part of a long list is drawn
        contentVisibility: 'auto',
        containIntrinsicSize: 'auto 46px',
        '&:hover': { bgcolor: 'action.hover' },
        '&:focus-visible': { outline: 2, outlineColor: 'primary.main', outlineOffset: '-2px' },
    },
    '& .d-item[aria-current=true]': { bgcolor: 'action.selected', boxShadow: 'inset 3px 0 0 var(--accent)' },
    '& .d-id': { color: 'text.secondary', fontSize: '0.75rem', wordBreak: 'break-all' },
} as const;

/** The datapoint of the last visit can be far down in the list */
function showOnce(element: HTMLElement | null): void {
    element?.scrollIntoView({ block: 'nearest' });
}

/** The datapoints with values; drawn again only if another one is chosen */
const DatapointList = React.memo(function DatapointList(props: {
    datapoints: DatapointInfo[];
    selected: string;
    onSelect: (id: string) => void;
}): React.JSX.Element {
    return (
        <>
            {props.datapoints.map(dp => (
                <button
                    key={dp.id}
                    type="button"
                    className="d-item"
                    aria-current={dp.id === props.selected}
                    ref={dp.id === props.selected ? showOnce : undefined}
                    onClick={() => props.onSelect(dp.id)}
                >
                    {[dp.name || dp.id, dp.room].filter(Boolean).join(' · ')}
                    <div className="d-id">
                        {dp.id}
                        {dp.active ? '' : `, ${I18n.t('not recorded anymore')}`}
                    </div>
                </button>
            ))}
        </>
    );
});

/** A value as it is stored: not rounded, and with its meaning if it has one */
function valueText(entry: RawEntry): string {
    const { val, text } = entry;
    const raw =
        typeof val === 'number' ? formatNumber(val, 10) : typeof val === 'object' ? JSON.stringify(val) : String(val);
    return text === undefined || text === raw ? raw : `${raw} (${text})`;
}

/** The stored values of every datapoint, as the data browser of history, sql and influxdb shows them: read only */
export function DataBrowser(props: { api: RecorderApi; visible: boolean }): React.JSX.Element {
    const { api, visible } = props;
    const [view, setView] = useState<View>(loadView);
    const [filter, setFilter] = useState('');
    const [datapoints, setDatapoints] = useState<DatapointInfo[] | null>(null);
    const [answer, setAnswer] = useState<RawEntriesAnswer | null>(null);
    const [refreshed, setRefreshed] = useState(0);
    const request = useMemo(() => ({ ...view, refreshed }), [view, refreshed]);
    /** The request that was answered last, also with an error */
    const [answered, setAnswered] = useState<typeof request | null>(null);
    const loading = !!view.id && answered !== request;
    const [exporting, setExporting] = useState(false);
    const [error, setError] = useState('');

    const loadDatapoints = useCallback((): void => {
        api.datapoints()
            .then(({ result }) =>
                setDatapoints(
                    result
                        .filter(dp => dp.values)
                        .sort(
                            (a, b) =>
                                Number(b.active) - Number(a.active) ||
                                compareText(a.name || a.id, b.name || b.id) ||
                                compareText(a.room || '', b.room || ''),
                        ),
                ),
            )
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    }, [api]);

    useEffect(() => {
        if (visible) {
            loadDatapoints();
        }
    }, [loadDatapoints, visible]);

    useEffect(() => {
        if (!visible || !request.id) {
            return undefined;
        }
        let outdated = false;
        const settle = (data: RawEntriesAnswer | null, message: string): void => {
            if (!outdated) {
                setAnswer(data);
                setError(message);
                setAnswered(request);
            }
        };
        api.rawEntries({
            id: request.id,
            start: toTime(request.start),
            end: toTime(request.end),
            sort: request.sort,
            limit: request.size,
            offset: request.page * request.size,
        })
            .then(data => settle(data, ''))
            .catch((e: unknown) => settle(null, e instanceof Error ? e.message : String(e)));
        return () => {
            outdated = true;
        };
    }, [api, request, visible]);

    /** Everything but the page itself starts with the first page */
    const change = useCallback((part: Partial<View>): void => {
        setView(old => {
            const next = { ...old, page: 0, ...part };
            window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: next.id, sort: next.sort, size: next.size }));
            return next;
        });
    }, []);
    const select = useCallback((id: string): void => change({ id }), [change]);

    const shown = useMemo(() => {
        const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
        return (datapoints ?? []).filter(dp => {
            const text = `${dp.name ?? ''} ${dp.room ?? ''} ${dp.func ?? ''} ${dp.id}`.toLowerCase();
            return words.every(word => text.includes(word));
        });
    }, [datapoints, filter]);

    const point = datapoints?.find(dp => dp.id === view.id);
    // the values of the datapoint chosen before must not stand under the name of another one
    const data = answer?.id === view.id ? answer : null;
    const total = data?.total ?? 0;
    const intervals = data?.intervals ?? 0;
    const withIntervals = intervals > 0;
    const withChanges = intervals < total;
    const first = total ? view.page * view.size + 1 : 0;
    const last = Math.min((view.page + 1) * view.size, total);
    const withUnit = (label: string): string => (data?.unit ? `${I18n.t(label)} (${data.unit})` : I18n.t(label));
    const meanText = (value: number | undefined): string => (value === undefined ? '' : formatNumber(value, 3));

    const renderRow = (entry: RawEntry, i: number): React.JSX.Element => {
        const isInterval = entry.min !== undefined;
        return (
            <tr
                // several entries can have the same time
                key={`${entry.ts}|${i}`}
                className="r-run"
            >
                <td
                    className="r-time"
                    title={String(entry.ts)}
                >
                    {formatTimestamp(entry.ts)}
                </td>
                <td className="d-val">{isInterval ? meanText(entry.val as number) : <div>{valueText(entry)}</div>}</td>
                {withIntervals ? (
                    <>
                        <td className="d-val">{meanText(entry.min)}</td>
                        <td className="d-val">{meanText(entry.max)}</td>
                        <td className="d-val">{meanText(entry.last)}</td>
                    </>
                ) : null}
                {withChanges ? (
                    <>
                        <td title={entry.ack === false ? I18n.t('Command') : undefined}>{entry.ack ? '✓' : ''}</td>
                        <td
                            className="r-sub d-source"
                            title={[entry.from, entry.user, entry.c].filter(Boolean).join('\n')}
                        >
                            {isInterval ? '' : formatSource({ ...entry, src: entry.src ?? 'system' })}
                        </td>
                    </>
                ) : null}
            </tr>
        );
    };

    return (
        <Box
            sx={{
                height: '100%',
                display: 'flex',
                flexDirection: { xs: 'column', md: 'row' },
                p: 1.5,
                gap: 1.5,
                boxSizing: 'border-box',
            }}
        >
            <Paper
                variant="outlined"
                sx={{
                    width: { xs: '100%', md: 340 },
                    height: { xs: '35%', md: '100%' },
                    flexShrink: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                }}
            >
                <TextField
                    size="small"
                    variant="standard"
                    value={filter}
                    onChange={e => setFilter(e.target.value)}
                    placeholder={I18n.t('Name, room or ID')}
                    sx={{ p: 1, flexShrink: 0 }}
                    slotProps={{
                        htmlInput: { 'aria-label': I18n.t('Name, room or ID') },
                        input: {
                            startAdornment: (
                                <InputAdornment position="start">
                                    <Search fontSize="small" />
                                </InputAdornment>
                            ),
                            endAdornment: filter ? (
                                <IconButton
                                    size="small"
                                    aria-label={I18n.t('Clear')}
                                    onClick={() => setFilter('')}
                                >
                                    <Close fontSize="small" />
                                </IconButton>
                            ) : null,
                        },
                    }}
                />
                {!datapoints && !error ? <LinearProgress /> : null}
                <Box
                    sx={LIST_SX}
                    style={{ '--accent': '#257de0' } as React.CSSProperties}
                >
                    <DatapointList
                        datapoints={shown}
                        selected={view.id}
                        onSelect={select}
                    />
                    {datapoints && !shown.length ? (
                        <Typography
                            color="text.secondary"
                            sx={{ p: 1.5 }}
                        >
                            {I18n.t('Nothing found')}
                        </Typography>
                    ) : null}
                </Box>
                <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ px: 1.5, py: 0.5, borderTop: 1, borderColor: 'divider', flexShrink: 0 }}
                >
                    {I18n.t('%s states', shown.length)}
                </Typography>
            </Paper>

            <Paper
                variant="outlined"
                sx={{
                    flexGrow: 1,
                    minWidth: 0,
                    minHeight: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    overflow: 'hidden',
                }}
            >
                {view.id ? (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, p: 1, flexShrink: 0 }}>
                        <Box sx={{ flex: '1 1 200px', minWidth: 0 }}>
                            <Typography
                                noWrap
                                sx={{ fontWeight: 600 }}
                            >
                                {point ? [point.name || point.id, point.room].filter(Boolean).join(' · ') : view.id}
                            </Typography>
                            {point?.name ? (
                                <Typography
                                    noWrap
                                    variant="caption"
                                    color="text.secondary"
                                    component="div"
                                    title={view.id}
                                >
                                    {view.id}
                                </Typography>
                            ) : null}
                        </Box>
                        {(['start', 'end'] as const).map(key => (
                            <TextField
                                key={key}
                                size="small"
                                type="datetime-local"
                                label={I18n.t(key === 'start' ? 'From' : 'To')}
                                value={view[key]}
                                onChange={e => change({ [key]: e.target.value })}
                                slotProps={{ inputLabel: { shrink: true } }}
                                // the icon of the calendar is drawn by the browser
                                sx={{ width: 205, colorScheme: theme => theme.palette.mode }}
                            />
                        ))}
                        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap' }}>
                            <Tooltip title={I18n.t(view.sort === 'desc' ? 'Newest first' : 'Oldest first')}>
                                <IconButton
                                    aria-label={I18n.t(view.sort === 'desc' ? 'Newest first' : 'Oldest first')}
                                    onClick={() => change({ sort: view.sort === 'desc' ? 'asc' : 'desc' })}
                                >
                                    {view.sort === 'desc' ? <ArrowDownward /> : <ArrowUpward />}
                                </IconButton>
                            </Tooltip>
                            <Tooltip title={I18n.t('Entries per page')}>
                                <Select
                                    size="small"
                                    variant="standard"
                                    value={view.size}
                                    onChange={e => change({ size: Number(e.target.value) })}
                                    sx={{ mx: 1 }}
                                >
                                    {PAGE_SIZES.map(size => (
                                        <MenuItem
                                            key={size}
                                            value={size}
                                        >
                                            {size}
                                        </MenuItem>
                                    ))}
                                </Select>
                            </Tooltip>
                            <IconButton
                                aria-label={I18n.t('Previous page')}
                                disabled={!view.page}
                                onClick={() => change({ page: view.page - 1 })}
                            >
                                <ChevronLeft />
                            </IconButton>
                            <Typography
                                variant="body2"
                                sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}
                            >
                                {I18n.t(
                                    '%s - %s of %s',
                                    formatNumber(first, 0),
                                    formatNumber(last, 0),
                                    formatNumber(total, 0),
                                )}
                            </Typography>
                            <IconButton
                                aria-label={I18n.t('Next page')}
                                disabled={last >= total}
                                onClick={() => change({ page: view.page + 1 })}
                            >
                                <ChevronRight />
                            </IconButton>
                            <Tooltip title={I18n.t('Refresh')}>
                                <IconButton onClick={() => setRefreshed(refreshed + 1)}>
                                    <Refresh />
                                </IconButton>
                            </Tooltip>
                            <Tooltip title={I18n.t('Export the values')}>
                                <span>
                                    <IconButton
                                        aria-label={I18n.t('Export the values')}
                                        disabled={!total}
                                        onClick={() => setExporting(true)}
                                    >
                                        <FileDownload />
                                    </IconButton>
                                </span>
                            </Tooltip>
                        </Box>
                    </Box>
                ) : null}
                <Box sx={{ height: 4, flexShrink: 0 }}>{loading ? <LinearProgress /> : null}</Box>
                {error ? (
                    <Alert
                        severity="error"
                        onClose={() => setError('')}
                    >
                        {error}
                    </Alert>
                ) : null}
                <Box sx={{ overflow: 'auto', flexGrow: 1, minHeight: 0 }}>
                    {!view.id ? (
                        <Typography
                            color="text.secondary"
                            sx={{ p: 2 }}
                        >
                            {I18n.t('Choose a datapoint to see its stored values.')}
                        </Typography>
                    ) : null}
                    {data && !total ? (
                        <Typography
                            color="text.secondary"
                            sx={{ p: 2 }}
                        >
                            {I18n.t('No values in this period: only changes are stored.')}
                        </Typography>
                    ) : null}
                    {data?.result.length ? (
                        <Box
                            component="table"
                            sx={{
                                ...TABLE_SX,
                                '& .d-val': { fontVariantNumeric: 'tabular-nums', wordBreak: 'break-word' },
                                '& .d-source': { whiteSpace: 'nowrap' },
                                '& .d-val div': { maxHeight: '6em', overflow: 'auto' },
                            }}
                        >
                            <thead>
                                <tr>
                                    <th>{I18n.t('Time')}</th>
                                    <th>{withUnit(withChanges ? 'Value' : 'Mean of 5 minutes')}</th>
                                    {withIntervals ? (
                                        <>
                                            <th>{I18n.t('Minimum')}</th>
                                            <th>{I18n.t('Maximum')}</th>
                                            <th>{I18n.t('Last value')}</th>
                                        </>
                                    ) : null}
                                    {withChanges ? (
                                        <>
                                            <th title={I18n.t('Confirmed by the device')}>{I18n.t('Ack')}</th>
                                            <th>{I18n.t('Source')}</th>
                                        </>
                                    ) : null}
                                </tr>
                            </thead>
                            <tbody>{data.result.map(renderRow)}</tbody>
                        </Box>
                    ) : null}
                </Box>
            </Paper>
            {exporting && data ? (
                <ExportDialog
                    api={api}
                    id={view.id}
                    name={point?.name || view.id}
                    start={toTime(view.start)}
                    end={toTime(view.end)}
                    total={total}
                    intervals={intervals}
                    onClose={() => setExporting(false)}
                />
            ) : null}
        </Box>
    );
}
