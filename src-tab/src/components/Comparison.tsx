import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
    Alert,
    Autocomplete,
    Box,
    createFilterOptions,
    IconButton,
    LinearProgress,
    Paper,
    TextField,
    ToggleButton,
    ToggleButtonGroup,
    Tooltip,
    Typography,
} from '@mui/material';
import { ChevronLeft, ChevronRight, Refresh } from '@mui/icons-material';
import { I18n } from '@iobroker/gui-components';

import {
    addDays,
    compareDays,
    otherPeriod,
    periodOf,
    shiftPeriod,
    type Amount,
    type CompareWith,
    type Period,
    type PeriodUnit,
} from '../../../src/lib/compare';
import type { DailyValuesAnswer, DatapointInfo, DayKind, RecorderApi } from '../api';
import { compareText, formatCalendarDay, formatMonth, formatSignedPercent, toLocalInput } from '../format';
import { TABLE_SX, Tile } from './common';
import { CompareChart, slotHints, slotName } from './CompareChart';
import { shareOf, unitOf, type Unit } from './units';

const STORAGE_KEY = 'recorder.compare';
const UNITS: { key: PeriodUnit; label: string }[] = [
    { key: 'week', label: 'Week' },
    { key: 'month', label: 'Month' },
    { key: 'year', label: 'Year' },
];
const KINDS: { key: DayKind; label: string }[] = [
    { key: 'level', label: 'Mean' },
    { key: 'counter', label: 'Consumption' },
    { key: 'duration', label: 'Time on' },
];
/** More hits than this are not drawn: type more of the name */
const MAX_OPTIONS = 200;

interface View {
    /** ID of the datapoint */
    id: string;
    unit: PeriodUnit;
    /** `null`: the year before as soon as it has data */
    compareWith: CompareWith | null;
    /** `null`: what the datapoint is */
    kind: DayKind | null;
}

function loadView(): View {
    const view: View = { id: '', unit: 'month', compareWith: null, kind: null };
    try {
        const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}') as Partial<View>;
        view.id = typeof stored.id === 'string' ? stored.id : '';
        view.unit = UNITS.find(u => u.key === stored.unit)?.key ?? view.unit;
        view.kind = KINDS.find(k => k.key === stored.kind)?.key ?? null;
        if (stored.compareWith === 'year' || stored.compareWith === 'previous') {
            view.compareWith = stored.compareWith;
        }
    } catch {
        // the defaults
    }
    return view;
}

/** The last day that is over */
function yesterday(): string {
    return addDays(toLocalInput(Date.now()).slice(0, 10), -1);
}

function periodName(unit: PeriodUnit, period: Period): string {
    return unit === 'year'
        ? period.start.slice(0, 4)
        : unit === 'month'
          ? formatMonth(period.start, 'full')
          : `${formatCalendarDay(period.start)} - ${formatCalendarDay(period.end)}`;
}

/** Name and room of a datapoint */
export function datapointLabel(dp: DatapointInfo): string {
    const name = dp.name || dp.id;
    return dp.room ? `${name} (${dp.room})` : name;
}

const filterOptions = createFilterOptions<DatapointInfo>({
    limit: MAX_OPTIONS,
    stringify: dp => `${datapointLabel(dp)} ${dp.func ?? ''} ${dp.id}`,
});

/** The key figures of both periods and their difference */
function Figures(props: {
    kind: DayKind;
    values: Unit;
    nowName: string;
    beforeName: string;
    now: Amount | null;
    before: Amount | null;
    both: { now: Amount; before: Amount } | null;
}): React.JSX.Element {
    const { kind, values, nowName, beforeName, now, before, both } = props;
    const isLevel = kind === 'level';
    const daysHint = (amount: Amount | null): string | undefined =>
        amount
            ? isLevel
                ? I18n.t('%s days', amount.days)
                : I18n.t('%s per day, %s days', values.format(amount.value / amount.days), amount.days)
            : undefined;

    let difference = '-';
    let hint = I18n.t('No day that both have');
    if (both) {
        const share = isLevel ? null : shareOf(both.now.value, both.before.value);
        const absolute = values.difference(both.now.value, both.before.value);
        difference = share === null ? absolute : formatSignedPercent(share);
        if (both.now.days === now?.days && both.before.days === before?.days) {
            hint = share === null ? I18n.t('%s days', both.now.days) : absolute.replace(/ \([^)]*\)$/, '');
        } else {
            // the numbers above count other days
            hint = I18n.t(
                '%s instead of %s on the %s days that both have',
                values.format(both.now.value),
                values.format(both.before.value),
                both.now.days,
            );
        }
    }
    return (
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, flexShrink: 0 }}>
            <Tile
                label={isLevel ? I18n.t('Mean, %s', nowName) : nowName}
                value={now ? values.format(now.value) : '-'}
                hint={daysHint(now) ?? I18n.t('No data')}
            />
            <Tile
                label={isLevel ? I18n.t('Mean, %s', beforeName) : beforeName}
                value={before ? values.format(before.value) : '-'}
                hint={daysHint(before) ?? I18n.t('No data')}
            />
            <Tile
                label={I18n.t('Difference')}
                value={difference}
                hint={hint}
            />
            {isLevel
                ? (
                      [
                          ['Lowest value', 'min'],
                          ['Highest value', 'max'],
                      ] as const
                  ).map(([label, key]) => (
                      <Tile
                          key={key}
                          label={I18n.t(label)}
                          value={now && now[key] !== null ? values.format(now[key]) : '-'}
                          hint={
                              before && before[key] !== null
                                  ? `${beforeName}: ${values.format(before[key])}`
                                  : undefined
                          }
                      />
                  ))
                : null}
        </Box>
    );
}

/** A week, a month or a year of one datapoint next to the one before, from the daily statistics */
export function Comparison(props: { api: RecorderApi; visible: boolean }): React.JSX.Element {
    const { api, visible } = props;
    const [view, setView] = useState<View>(loadView);
    const [day, setDay] = useState<string>(yesterday);
    const [datapoints, setDatapoints] = useState<DatapointInfo[] | null>(null);
    const [loaded, setAnswer] = useState<DailyValuesAnswer | null>(null);
    const [error, setError] = useState('');

    const { id, unit } = view;
    const period = useMemo(() => periodOf(unit, day), [unit, day]);
    const [refreshed, setRefreshed] = useState(0);
    // everything from the year before: another period to compare with needs no further request
    const request = useMemo(
        () => ({ id, start: otherPeriod(unit, period, 'year').start, end: period.end, refreshed }),
        [id, unit, period, refreshed],
    );
    /** The request that was answered last, also with an error */
    const [answered, setAnswered] = useState<typeof request | null>(null);
    const loading = !!id && answered !== request;

    const loadDatapoints = useCallback((): void => {
        api.datapoints()
            .then(({ result }) =>
                setDatapoints(
                    result
                        .filter(dp => dp.daily)
                        .sort(
                            (a, b) =>
                                Number(b.active) - Number(a.active) ||
                                compareText(datapointLabel(a), datapointLabel(b)),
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
        const settle = (data: DailyValuesAnswer | null, message: string): void => {
            if (!outdated) {
                setAnswer(data);
                setError(message);
                setAnswered(request);
            }
        };
        api.dailyValues({ id: request.id, start: request.start, end: request.end })
            .then(data => settle(data, ''))
            .catch((e: unknown) => settle(null, e instanceof Error ? e.message : String(e)));
        return () => {
            outdated = true;
        };
    }, [api, request, visible]);

    const change = (part: Partial<View>): void => {
        const next = { ...view, ...part };
        setView(next);
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    };

    // the values of the period shown before stay until the new ones are there, but not the ones of another datapoint
    const answer = loaded?.id === id ? loaded : null;
    const first = answer?.first ?? '';
    const last = answer?.last ?? yesterday();
    const kind = view.kind ?? answer?.kind ?? 'level';
    const compareWith =
        view.compareWith ?? (first && otherPeriod(unit, period, 'year').end >= first ? 'year' : 'previous');
    const other = useMemo(() => otherPeriod(unit, period, compareWith), [unit, period, compareWith]);
    const comparison = useMemo(
        () => (answer ? compareDays(unit, kind, period, other, answer.days) : null),
        [answer, unit, kind, period, other],
    );
    const values = useMemo(
        () =>
            unitOf(
                kind,
                answer?.unit ?? null,
                Math.max(
                    0,
                    ...(comparison?.slots ?? []).flatMap(s => [
                        Math.abs(s.now?.value ?? 0),
                        Math.abs(s.before?.value ?? 0),
                    ]),
                ),
            ),
        [kind, answer, comparison],
    );

    const nowName = periodName(unit, period);
    const beforeName = periodName(unit, other);
    const selected = datapoints?.find(dp => dp.id === id) ?? null;
    const isBoolean = answer?.type === 'Boolean';
    const next = shiftPeriod(unit, period, 1);

    const renderRows = (): React.JSX.Element[] =>
        (comparison?.slots ?? []).map(slot => {
            const cell = (amount: Amount | null): React.ReactNode =>
                amount ? (
                    <>
                        {values.format(amount.value)}
                        {amount.min !== null && amount.max !== null ? (
                            <div className="r-sub">
                                {I18n.t('%s to %s', values.format(amount.min), values.format(amount.max))}
                            </div>
                        ) : null}
                    </>
                ) : null;
            const key = slot.current?.start ?? slot.other!.start;
            return (
                <tr
                    key={key}
                    className="r-run"
                >
                    <td>
                        {slot.current ? slotName(unit, slot.current.start) : ''}
                        {slotHints(slot, unit).map(hint => (
                            <div
                                key={hint}
                                className="r-sub"
                            >
                                {hint}
                            </div>
                        ))}
                    </td>
                    <td className="r-num">{cell(slot.now)}</td>
                    <td>{slot.other ? slotName(unit, slot.other.start) : ''}</td>
                    <td className="r-num">{cell(slot.before)}</td>
                    <td className="r-num">
                        {slot.now && slot.before ? values.difference(slot.now.value, slot.before.value) : ''}
                    </td>
                </tr>
            );
        });

    return (
        <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', p: 1.5, gap: 1.5, overflow: 'auto' }}>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
                <Autocomplete
                    size="small"
                    options={datapoints ?? []}
                    loading={!datapoints}
                    value={selected}
                    filterOptions={filterOptions}
                    getOptionLabel={datapointLabel}
                    getOptionKey={dp => dp.id}
                    isOptionEqualToValue={(a, b) => a.id === b.id}
                    noOptionsText={I18n.t('Nothing found')}
                    // what the values are depends on the datapoint
                    onChange={(_e, dp) => change({ id: dp?.id ?? '', kind: null })}
                    renderOption={(optionProps, dp) => {
                        const { key, ...rest } = optionProps;
                        return (
                            <li
                                key={key}
                                {...rest}
                            >
                                <div>
                                    {datapointLabel(dp)}
                                    <Typography
                                        variant="caption"
                                        color="text.secondary"
                                        component="div"
                                        sx={{ wordBreak: 'break-all' }}
                                    >
                                        {dp.id}
                                        {dp.active ? '' : `, ${I18n.t('not recorded anymore')}`}
                                    </Typography>
                                </div>
                            </li>
                        );
                    }}
                    renderInput={params => (
                        <TextField
                            {...params}
                            label={I18n.t('Datapoint')}
                            placeholder={I18n.t('Name, room or ID')}
                        />
                    )}
                    sx={{ minWidth: 260, maxWidth: 560, flexGrow: 1 }}
                />
                <ToggleButtonGroup
                    size="small"
                    exclusive
                    value={unit}
                    onChange={(_e, value: PeriodUnit | null) => value && change({ unit: value })}
                >
                    {UNITS.map(u => (
                        <ToggleButton
                            key={u.key}
                            value={u.key}
                        >
                            {I18n.t(u.label)}
                        </ToggleButton>
                    ))}
                </ToggleButtonGroup>
                <Box sx={{ display: 'flex', alignItems: 'center' }}>
                    <IconButton
                        aria-label={I18n.t('Previous period')}
                        disabled={!!first && period.start <= first}
                        onClick={() => setDay(shiftPeriod(unit, period, -1).end)}
                    >
                        <ChevronLeft />
                    </IconButton>
                    <Typography sx={{ minWidth: 130, textAlign: 'center' }}>{nowName}</Typography>
                    <IconButton
                        aria-label={I18n.t('Next period')}
                        disabled={next.start > last}
                        // the running period: until yesterday, so that another unit stays in the present
                        onClick={() => setDay(next.end > last ? last : next.end)}
                    >
                        <ChevronRight />
                    </IconButton>
                </Box>
                <Tooltip title={I18n.t('Refresh')}>
                    <IconButton onClick={() => setRefreshed(refreshed + 1)}>
                        <Refresh />
                    </IconButton>
                </Tooltip>
            </Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
                <Typography
                    variant="body2"
                    color="text.secondary"
                >
                    {I18n.t('Compare with')}
                </Typography>
                {unit === 'year' ? (
                    <Typography variant="body2">{beforeName}</Typography>
                ) : (
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={compareWith}
                        onChange={(_e, value: CompareWith | null) => value && change({ compareWith: value })}
                    >
                        <ToggleButton value="year">{I18n.t('Year before')}</ToggleButton>
                        <ToggleButton value="previous">
                            {I18n.t(unit === 'week' ? 'Week before' : 'Month before')}
                        </ToggleButton>
                    </ToggleButtonGroup>
                )}
                {answer && !isBoolean ? (
                    <ToggleButtonGroup
                        size="small"
                        exclusive
                        value={kind}
                        onChange={(_e, value: DayKind | null) =>
                            value && change({ kind: value === answer.kind ? null : value })
                        }
                    >
                        {KINDS.map(k => (
                            <ToggleButton
                                key={k.key}
                                value={k.key}
                            >
                                {I18n.t(k.label)}
                            </ToggleButton>
                        ))}
                    </ToggleButtonGroup>
                ) : null}
            </Box>
            <Box sx={{ height: 4, my: -1 }}>{loading || (!datapoints && !error) ? <LinearProgress /> : null}</Box>

            {error ? (
                <Alert
                    severity="error"
                    onClose={() => setError('')}
                >
                    {error}
                </Alert>
            ) : null}
            {!id && datapoints ? (
                <Typography color="text.secondary">
                    {I18n.t(
                        'Choose a datapoint: the energy of this month next to the one of the last, or a temperature.',
                    )}
                </Typography>
            ) : null}

            {answer && comparison ? (
                <>
                    <Figures
                        kind={kind}
                        values={values}
                        nowName={nowName}
                        beforeName={beforeName}
                        now={comparison.now}
                        before={comparison.before}
                        both={comparison.both}
                    />
                    {other.start < first ? (
                        <Typography
                            variant="body2"
                            color="text.secondary"
                        >
                            {I18n.t('This datapoint is recorded since %s.', formatCalendarDay(first))}
                        </Typography>
                    ) : null}
                    <Paper
                        variant="outlined"
                        sx={{ p: 1.5, flexShrink: 0 }}
                    >
                        <CompareChart
                            unit={unit}
                            kind={kind}
                            comparison={comparison}
                            nowName={nowName}
                            beforeName={beforeName}
                            values={values}
                        />
                    </Paper>
                    <Paper
                        variant="outlined"
                        sx={{ flexShrink: 0, overflowX: 'auto' }}
                    >
                        <Box
                            component="table"
                            // not stretched: the numbers stay next to their days
                            sx={{ ...TABLE_SX, width: 'auto', '& th, & td': { ...TABLE_SX['& th, & td'], px: 1.5 } }}
                        >
                            <thead>
                                <tr>
                                    <th colSpan={2}>{nowName}</th>
                                    <th colSpan={2}>{beforeName}</th>
                                    <th className="r-num">{I18n.t('Difference')}</th>
                                </tr>
                            </thead>
                            <tbody>{renderRows()}</tbody>
                        </Box>
                    </Paper>
                    {period.end > last ? (
                        <Typography
                            variant="caption"
                            color="text.secondary"
                        >
                            {I18n.t('Days count when they are over: until %s.', formatCalendarDay(last))}
                        </Typography>
                    ) : null}
                </>
            ) : null}
        </Box>
    );
}
