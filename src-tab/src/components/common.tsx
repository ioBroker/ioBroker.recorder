import React from 'react';
import { Paper, Typography } from '@mui/material';

/** One plain table per list instead of MUI cells: hundreds of rows are drawn at once */
export const TABLE_SX = {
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
    '& .r-run': { '&:hover': { bgcolor: 'action.hover' } },
    '& .r-sub': { color: 'text.secondary' },
} as const;

/** A key figure */
export function Tile(props: { label: string; value: string; hint?: string }): React.JSX.Element {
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
