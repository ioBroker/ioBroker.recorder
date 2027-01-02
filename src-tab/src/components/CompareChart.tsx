import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Paper, Typography, useTheme } from '@mui/material';
import { I18n } from '@iobroker/gui-components';

import type { Comparison, PeriodUnit, Slot } from '../../../src/lib/compare';
import type { DayKind } from '../api';
import { formatCalendarDay, formatMonth, formatWeekday } from '../format';
import type { Unit } from './units';

/** The chosen period has the accent, the other one steps back */
const COLORS = {
    light: { now: '#257de0', before: '#8a8f98' },
    dark: { now: '#338ced', before: '#7d828b' },
};

const HEIGHT = 280;
const TOP = 10;
const BOTTOM = 24;
const MAX_COLUMN = 24;
/** Between the two columns of a day */
const GAP = 2;

interface CompareChartProps {
    unit: PeriodUnit;
    kind: DayKind;
    comparison: Comparison;
    /** Names of the periods: "December 2026" */
    nowName: string;
    beforeName: string;
    /** How values are written */
    values: Unit;
}

/** Round steps (1, 2, 5 x 10^n) that cover the range with about `count` lines */
function axisTicks(min: number, max: number, count: number): number[] {
    const span = max - min || Math.abs(max) || 1;
    const rough = span / count;
    const power = 10 ** Math.floor(Math.log10(rough));
    const step = [1, 2, 5, 10].map(n => n * power).find(s => s >= rough) ?? 10 * power;
    const result: number[] = [];
    for (let i = Math.floor(min / step + 1e-9); i <= Math.ceil(max / step - 1e-9); i++) {
        // no 0.30000000000000004
        result.push(Number((i * step).toPrecision(12)));
    }
    if (result.length < 2) {
        result.push(result[0] + step);
    }
    return result;
}

/** What a slot is called: "Mon", "24" or "Dec" on the axis */
function slotLabel(unit: PeriodUnit, slot: Slot): string {
    const day = (slot.current ?? slot.other!).start;
    return unit === 'week'
        ? formatWeekday(day)
        : unit === 'month'
          ? String(Number(day.slice(8)))
          : formatMonth(day, 'short');
}

/** "Fr, 25.12.2026" or "December 2026" */
export function slotName(unit: PeriodUnit, start: string): string {
    return unit === 'year' ? formatMonth(start, 'full') : formatCalendarDay(start, true);
}

/** What has to be known about the values of a slot */
export function slotHints(slot: Slot, unit: PeriodUnit): string[] {
    const hints: string[] = [];
    if (slot.partial) {
        hints.push(I18n.t('Only the %s days that both have', slot.now?.days ?? 0));
    }
    for (const amount of [slot.now, slot.before]) {
        if (amount && unit !== 'year' && amount.hours < 22) {
            hints.push(I18n.t('Only %s h recorded', amount.hours));
        }
        if (amount?.gap && unit !== 'year') {
            hints.push(I18n.t('Includes the days without values before'));
        }
    }
    return [...new Set(hints)];
}

/** A column with rounded ends, standing on (or hanging from) the base line */
function columnPath(x: number, width: number, base: number, end: number): string {
    const r = Math.min(4, width / 2, Math.abs(base - end));
    const dir = end < base ? 1 : -1;
    return `M${x},${base}V${end + dir * r}Q${x},${end} ${x + r},${end}H${x + width - r}Q${x + width},${end} ${x + width},${end + dir * r}V${base}Z`;
}

/** Splits the slots into runs with values: a gap in the recording is a gap in the line */
function runsOf<T>(items: (T | null)[]): T[][] {
    const runs: T[][] = [];
    let run: T[] | null = null;
    for (const item of items) {
        if (item === null) {
            run = null;
        } else if (run) {
            run.push(item);
        } else {
            run = [item];
            runs.push(run);
        }
    }
    return runs;
}

function linePath(points: { x: number; y: number }[]): string {
    return points.map(({ x, y }, i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
}

function Swatch(props: { color: string; line: boolean }): React.JSX.Element {
    return (
        <Box
            component="span"
            sx={{
                display: 'inline-block',
                flexShrink: 0,
                width: 12,
                height: props.line ? 3 : 12,
                borderRadius: props.line ? '2px' : '3px',
                bgcolor: props.color,
            }}
        />
    );
}

/**
 * Two periods on top of each other: lines with the daily means, or two columns per day for sums. The pointer or the
 * arrow keys show the values of a day; the table below the chart has all of them.
 */
export function CompareChart(props: CompareChartProps): React.JSX.Element {
    const { unit, kind, comparison, nowName, beforeName, values } = props;
    const { slots } = comparison;
    const theme = useTheme();
    const colors = COLORS[theme.palette.mode];
    const ref = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(800);
    const [pointed, setActive] = useState<number | null>(null);
    // another period can have fewer days
    const active = pointed !== null && pointed < slots.length ? pointed : null;

    useEffect(() => {
        const element = ref.current;
        if (!element) {
            return undefined;
        }
        const observer = new ResizeObserver(entries => {
            setWidth(Math.max(240, Math.round(entries[0].contentRect.width)));
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    const isLevel = kind === 'level';
    const axis = useMemo(() => {
        const numbers = slots.flatMap(({ now, before }) => [
            now?.value ?? null,
            before?.value ?? null,
            ...(isLevel ? [now?.min ?? null, now?.max ?? null] : [0]),
        ]);
        const known = numbers.filter(n => n !== null).map(n => n / values.scale);
        return known.length ? axisTicks(Math.min(...known), Math.max(...known), 4) : [0, 1];
    }, [slots, isLevel, values]);

    const labels = axis.map(tick => values.axis(tick));
    const left = Math.max(...labels.map(label => label.length)) * 6.5 + 12;
    const plotWidth = Math.max(1, width - left - 4);
    const plotHeight = HEIGHT - TOP - BOTTOM;
    const bottom = axis[0];
    const span = axis[axis.length - 1] - bottom;
    const y = (value: number): number => TOP + plotHeight * (1 - (value / values.scale - bottom) / span);
    const slotWidth = plotWidth / slots.length;
    const center = (i: number): number => left + (i + 0.5) * slotWidth;
    const column = Math.min(MAX_COLUMN, Math.max(1, (slotWidth * 0.76 - GAP) / 2));
    const labelStep = [1, 2, 5, 10].find(n => n * slotWidth >= (unit === 'month' ? 22 : 34)) ?? 10;
    const hasLabel = (i: number): boolean =>
        // the 1st, 5th, 10th ... of a month
        labelStep === 1 || i === 0 || (unit === 'month' ? (i + 1) % labelStep === 0 : i % labelStep === 0);

    const seek = (clientX: number): void => {
        const rect = ref.current?.getBoundingClientRect();
        if (rect) {
            const i = Math.floor((clientX - rect.left - left) / slotWidth);
            setActive(Math.min(Math.max(i, 0), slots.length - 1));
        }
    };

    const pointsOf = (key: 'now' | 'before'): ({ x: number; y: number } | null)[] =>
        slots.map((slot, i) => (slot[key] ? { x: center(i), y: y(slot[key].value) } : null));
    const surface = theme.palette.background.paper;

    const renderLevel = (): React.JSX.Element => {
        const band = runsOf(
            slots.map(({ now }, i) =>
                now && now.min !== null && now.max !== null
                    ? { x: center(i), top: y(now.max), bottom: y(now.min) }
                    : null,
            ),
        );
        return (
            <g>
                {band.map(run =>
                    run.length > 1 ? (
                        <path
                            key={run[0].x}
                            d={`${linePath(run.map(p => ({ x: p.x, y: p.top })))}${linePath(
                                [...run].reverse().map(p => ({ x: p.x, y: p.bottom })),
                            ).replace('M', 'L')}Z`}
                            fill={colors.now}
                            opacity={0.14}
                        />
                    ) : (
                        <rect
                            key={run[0].x}
                            x={run[0].x - 4}
                            y={run[0].top}
                            width={8}
                            height={Math.max(1, run[0].bottom - run[0].top)}
                            fill={colors.now}
                            opacity={0.14}
                        />
                    ),
                )}
                {(['before', 'now'] as const).map(key =>
                    runsOf(pointsOf(key)).map(run => (
                        <g key={`${key}|${run[0].x}`}>
                            <path
                                d={linePath(run)}
                                fill="none"
                                stroke={colors[key]}
                                strokeWidth={2}
                                strokeLinejoin="round"
                                strokeLinecap="round"
                            />
                            {/* a few points, or one without neighbors, are marked */}
                            {slots.length <= 12 || run.length === 1
                                ? run.map(p => (
                                      <circle
                                          key={p.x}
                                          cx={p.x}
                                          cy={p.y}
                                          r={4}
                                          fill={colors[key]}
                                          stroke={surface}
                                          strokeWidth={2}
                                      />
                                  ))
                                : null}
                        </g>
                    )),
                )}
            </g>
        );
    };

    const renderColumns = (): React.JSX.Element => (
        <g>
            {slots.map((slot, i) =>
                (['before', 'now'] as const).map(key => {
                    const value = slot[key]?.value;
                    if (!value) {
                        return null;
                    }
                    const x = key === 'before' ? center(i) - GAP / 2 - column : center(i) + GAP / 2;
                    // a small value stays visible
                    const end = value > 0 ? Math.min(y(value), y(0) - 1) : Math.max(y(value), y(0) + 1);
                    return (
                        <path
                            key={`${key}|${i}`}
                            d={columnPath(x, column, y(0), end)}
                            fill={colors[key]}
                        />
                    );
                }),
            )}
        </g>
    );

    const renderTooltip = (i: number): React.JSX.Element => {
        const slot = slots[i];
        const rows = (
            [
                ['now', slot.current],
                ['before', slot.other],
            ] as const
        ).filter(([, period]) => period);
        const difference = slot.now && slot.before ? values.difference(slot.now.value, slot.before.value) : '';
        const onLeft = center(i) > width / 2;
        return (
            <Paper
                elevation={4}
                sx={{
                    position: 'absolute',
                    top: TOP,
                    [onLeft ? 'right' : 'left']: onLeft ? width - center(i) + 12 : center(i) + 12,
                    px: 1.5,
                    py: 1,
                    pointerEvents: 'none',
                    maxWidth: 300,
                    zIndex: 2,
                }}
            >
                {rows.map(([key, period]) => {
                    const amount = slot[key];
                    return (
                        <Box
                            key={key}
                            sx={{ display: 'flex', alignItems: 'center', gap: 1, whiteSpace: 'nowrap' }}
                        >
                            <Swatch
                                color={colors[key]}
                                line={isLevel}
                            />
                            <Typography
                                variant="body2"
                                sx={{ fontWeight: 600 }}
                            >
                                {amount ? values.format(amount.value) : '-'}
                            </Typography>
                            <Typography
                                variant="caption"
                                color="text.secondary"
                            >
                                {slotName(unit, period!.start)}
                                {amount && amount.min !== null && amount.max !== null ? (
                                    <>
                                        <br />
                                        {I18n.t('%s to %s', values.format(amount.min), values.format(amount.max))}
                                    </>
                                ) : null}
                            </Typography>
                        </Box>
                    );
                })}
                {difference ? <Typography variant="body2">{I18n.t('Difference: %s', difference)}</Typography> : null}
                {slotHints(slot, unit).map(hint => (
                    <Typography
                        key={hint}
                        variant="caption"
                        color="text.secondary"
                        component="div"
                    >
                        {hint}
                    </Typography>
                ))}
            </Paper>
        );
    };

    return (
        <Box>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 2, mb: 0.5 }}>
                {(
                    [
                        [colors.now, nowName],
                        [colors.before, beforeName],
                    ] as const
                ).map(([color, name]) => (
                    <Box
                        key={name}
                        sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}
                    >
                        <Swatch
                            color={color}
                            line={isLevel}
                        />
                        <Typography variant="body2">{name}</Typography>
                    </Box>
                ))}
                {isLevel ? (
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        <Box
                            component="span"
                            sx={{ width: 12, height: 12, borderRadius: '3px', bgcolor: colors.now, opacity: 0.25 }}
                        />
                        <Typography
                            variant="body2"
                            color="text.secondary"
                        >
                            {I18n.t('Lowest to highest value')}
                        </Typography>
                    </Box>
                ) : null}
            </Box>
            <Box
                ref={ref}
                tabIndex={0}
                role="img"
                aria-label={I18n.t('%s compared with %s', nowName, beforeName)}
                sx={{
                    position: 'relative',
                    width: '100%',
                    height: HEIGHT,
                    outline: 'none',
                    touchAction: 'pan-y',
                    borderRadius: 1,
                    '&:focus-visible': { boxShadow: `0 0 0 2px ${theme.palette.primary.main}` },
                }}
                onPointerMove={e => seek(e.clientX)}
                onPointerDown={e => seek(e.clientX)}
                onPointerLeave={() => setActive(null)}
                onBlur={() => setActive(null)}
                onKeyDown={e => {
                    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                        e.preventDefault();
                        const next = active === null ? 0 : active + (e.key === 'ArrowLeft' ? -1 : 1);
                        setActive(Math.min(Math.max(next, 0), slots.length - 1));
                    } else if (e.key === 'Escape') {
                        setActive(null);
                    }
                }}
            >
                <svg
                    width={width}
                    height={HEIGHT}
                    style={{ display: 'block' }}
                >
                    {active !== null ? (
                        <rect
                            x={left + active * slotWidth}
                            y={TOP}
                            width={slotWidth}
                            height={plotHeight}
                            fill={theme.palette.action.hover}
                        />
                    ) : null}
                    {axis.map((tick, i) => (
                        <g key={tick}>
                            <line
                                x1={left}
                                x2={width - 4}
                                y1={y(tick * values.scale)}
                                y2={y(tick * values.scale)}
                                stroke={!isLevel && tick === 0 ? theme.palette.text.secondary : theme.palette.divider}
                                shapeRendering="crispEdges"
                            />
                            <text
                                x={left - 6}
                                y={y(tick * values.scale) + 4}
                                fontSize={11}
                                textAnchor="end"
                                fill={theme.palette.text.secondary}
                            >
                                {labels[i]}
                            </text>
                        </g>
                    ))}
                    {slots.map((slot, i) =>
                        hasLabel(i) ? (
                            <text
                                key={i}
                                x={center(i)}
                                y={HEIGHT - 6}
                                fontSize={11}
                                textAnchor="middle"
                                fill={theme.palette.text.secondary}
                            >
                                {slotLabel(unit, slot)}
                            </text>
                        ) : null,
                    )}
                    {isLevel ? renderLevel() : renderColumns()}
                    {active !== null && isLevel
                        ? (['before', 'now'] as const).map(key =>
                              slots[active]?.[key] ? (
                                  <circle
                                      key={key}
                                      cx={center(active)}
                                      cy={y(slots[active][key].value)}
                                      r={5}
                                      fill={colors[key]}
                                      stroke={surface}
                                      strokeWidth={2}
                                  />
                              ) : null,
                          )
                        : null}
                </svg>
                {active !== null && slots[active] ? renderTooltip(active) : null}
            </Box>
        </Box>
    );
}
