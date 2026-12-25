import React, { useState } from 'react';
import { Box, Paper, useTheme } from '@mui/material';
import { I18n } from '@iobroker/gui-components';

export interface DonutItem {
    key: string;
    name: string;
    value: number;
}

interface Slice extends DonutItem {
    color: string;
    /** 0-1 */
    share: number;
    /** The sum of the small ones */
    other?: boolean;
}

/**
 * In this order neighbors stay distinguishable with a color vision deficiency, on a light and on a
 * dark background. Not all pairs do: never pick from the middle, and never add a seventh color.
 */
const COLORS = {
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'],
    dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'],
};
const OTHER = { light: '#8a8f98', dark: '#7d828b' };
/** More parts than this are summed up as "Other" */
const NAMED = COLORS.light.length;
/** Smaller parts cannot be seen */
const MIN_SHARE = 0.01;

const SIZE = 200;
const OUTER = 96;
const INNER = 64;

const PERCENT = new Map<number, Intl.NumberFormat>();

function formatPercent(share: number): string {
    // "3.4 %", but "34 %"
    const digits = share < 0.1 ? 1 : 0;
    let format = PERCENT.get(digits);
    if (!format) {
        format = new Intl.NumberFormat(I18n.getLanguage(), { style: 'percent', maximumFractionDigits: digits });
        PERCENT.set(digits, format);
    }
    return format.format(share);
}

function toSlices(items: DonutItem[], mode: 'light' | 'dark'): Slice[] {
    const sorted = items.filter(item => item.value > 0).sort((a, b) => b.value - a.value);
    const sum = sorted.reduce((s, item) => s + item.value, 0);
    let named = sorted;
    if (sorted.length > NAMED) {
        named = sorted.slice(0, NAMED - 1).filter((item, i) => i < 2 || item.value / sum >= MIN_SHARE);
    }
    const slices: Slice[] = named.map((item, i) => ({
        ...item,
        color: COLORS[mode][i],
        share: item.value / sum,
    }));
    const rest = sorted.slice(named.length);
    if (rest.length) {
        const value = rest.reduce((s, item) => s + item.value, 0);
        slices.push({
            key: '',
            name: `${I18n.t('Other')} (${rest.length})`,
            value,
            color: OTHER[mode],
            share: value / sum,
            other: true,
        });
    }
    return slices;
}

/** A part of the ring; `from` and `to` in turns, clockwise from the top */
function ringPath(from: number, to: number): string {
    const point = (turn: number, radius: number): string => {
        const angle = turn * 2 * Math.PI;
        return `${(Math.sin(angle) * radius).toFixed(3)} ${(-Math.cos(angle) * radius).toFixed(3)}`;
    };
    // a full turn would start and end in the same point and draw nothing
    const end = Math.min(to, from + 0.9999);
    const large = end - from > 0.5 ? 1 : 0;
    return `M${point(from, OUTER)}A${OUTER} ${OUTER} 0 ${large} 1 ${point(end, OUTER)}L${point(end, INNER)}A${INNER} ${INNER} 0 ${large} 0 ${point(from, INNER)}Z`;
}

const DONUT_SX = {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
    p: 1.5,
    flex: '3 1 300px',
    minWidth: 0,
    '& .d-ring': { position: 'relative', width: SIZE, height: SIZE, flexShrink: 0 },
    // the gap between the parts has the color of the background
    '& .d-ring path': { stroke: 'var(--d-gap)', strokeWidth: 2, transition: 'opacity 0.15s' },
    '& .d-center': {
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        textAlign: 'center',
        pointerEvents: 'none',
        // inside the ring
        px: '42px',
    },
    '& .d-value': { typography: 'h6', lineHeight: 1.2 },
    '& .d-name': {
        typography: 'caption',
        color: 'text.secondary',
        lineHeight: 1.2,
        maxWidth: '100%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
    },
    '& .d-side': { flex: '1 1 260px', minWidth: 0, maxWidth: 560 },
    '& .d-legend': { listStyle: 'none', m: 0, mt: 1, p: 0, typography: 'body2' },
    '& .d-item': {
        display: 'grid',
        gridTemplateColumns: '12px minmax(0, 1fr) auto 56px',
        alignItems: 'center',
        columnGap: 1,
        width: '100%',
        px: 0.5,
        py: 0.375,
        border: 0,
        borderRadius: 1,
        bgcolor: 'transparent',
        color: 'inherit',
        font: 'inherit',
        textAlign: 'left',
    },
    '& button.d-item': { cursor: 'pointer' },
    '& .d-item.d-active': { bgcolor: 'action.hover' },
    '& .d-dot': { width: 12, height: 12, borderRadius: '3px' },
    '& .d-label': { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
    '& .d-num': { textAlign: 'right', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
    '& .d-percent': { color: 'text.secondary' },
} as const;

/** The shares of the groups: the biggest ones by name, the rest as "Other" */
export function Donut(props: {
    items: DonutItem[];
    /** Shown in the middle. Less than the sum of the items if a device is in two rooms */
    total: number;
    format: (value: number) => string;
    onSelect: (key: string) => void;
    header: React.ReactNode;
}): React.JSX.Element {
    const { items, total, format, onSelect, header } = props;
    const theme = useTheme();
    const [active, setActive] = useState<number | null>(null);
    const slices = toSlices(items, theme.palette.mode);
    const current = active === null ? undefined : slices[active];

    const hover = (index: number): Pick<React.HTMLAttributes<Element>, 'onMouseEnter' | 'onMouseLeave'> => ({
        onMouseEnter: () => setActive(index),
        onMouseLeave: () => setActive(null),
    });

    const starts: number[] = [];
    slices.reduce((turn, slice) => {
        starts.push(turn);
        return turn + slice.share;
    }, 0);

    return (
        <Paper
            variant="outlined"
            sx={DONUT_SX}
            style={{ '--d-gap': theme.palette.background.paper } as React.CSSProperties}
        >
            <div className="d-ring">
                {/* the legend says the same as text */}
                <svg
                    viewBox={`${-SIZE / 2} ${-SIZE / 2} ${SIZE} ${SIZE}`}
                    width={SIZE}
                    height={SIZE}
                    aria-hidden="true"
                >
                    {slices.map((slice, i) => (
                        <path
                            key={slice.other ? '|other' : slice.key}
                            d={ringPath(starts[i], starts[i] + slice.share)}
                            fill={slice.color}
                            opacity={active === null || active === i ? 1 : 0.35}
                            style={slice.other ? undefined : { cursor: 'pointer' }}
                            onClick={slice.other ? undefined : () => onSelect(slice.key)}
                            {...hover(i)}
                        />
                    ))}
                </svg>
                <div className="d-center">
                    <div className="d-value">{format(current ? current.value : total)}</div>
                    <Box className="d-name">
                        {current ? `${current.name} · ${formatPercent(current.share)}` : I18n.t('Total')}
                    </Box>
                </div>
            </div>
            <div className="d-side">
                {header}
                <ul className="d-legend">
                    {slices.map((slice, i) => {
                        const className = `d-item${active === i ? ' d-active' : ''}`;
                        const content = (
                            <>
                                <span
                                    className="d-dot"
                                    style={{ backgroundColor: slice.color }}
                                />
                                <span
                                    className="d-label"
                                    title={slice.name}
                                >
                                    {slice.name}
                                </span>
                                <span className="d-num">{format(slice.value)}</span>
                                <span className="d-num d-percent">{formatPercent(slice.share)}</span>
                            </>
                        );
                        return (
                            <li key={slice.other ? '|other' : slice.key}>
                                {slice.other ? (
                                    <div
                                        className={className}
                                        {...hover(i)}
                                    >
                                        {content}
                                    </div>
                                ) : (
                                    <button
                                        type="button"
                                        className={className}
                                        onClick={() => onSelect(slice.key)}
                                        onFocus={() => setActive(i)}
                                        onBlur={() => setActive(null)}
                                        {...hover(i)}
                                    >
                                        {content}
                                    </button>
                                )}
                            </li>
                        );
                    })}
                </ul>
            </div>
        </Paper>
    );
}
