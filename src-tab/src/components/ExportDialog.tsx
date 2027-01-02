import React, { useEffect, useRef, useState } from 'react';
import {
    Alert,
    Button,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    LinearProgress,
    MenuItem,
    TextField,
    Typography,
} from '@mui/material';
import { I18n } from '@iobroker/gui-components';

import type { RecorderApi } from '../api';
import { formatNumber, formatTimestamp } from '../format';
import { defaultSeparators, ExportFile, exportName, type ExportOptions } from './exportData';

/** Entries per request; the adapter gives at most this many */
const PAGE = 5000;

interface ExportDialogProps {
    api: RecorderApi;
    id: string;
    name: string;
    start: number | undefined;
    end: number | undefined;
    /** The entries of the period, and how many of them are 5 minute intervals */
    total: number;
    intervals: number;
    onClose: () => void;
}

/** Writes all entries of the chosen period into a CSV or JSON file */
export function ExportDialog(props: ExportDialogProps): React.JSX.Element {
    const { api, id, name, start, end, total, intervals, onClose } = props;
    const [options, setOptions] = useState<ExportOptions>(() => ({ format: 'csv', ...defaultSeparators() }));
    const [done, setDone] = useState<number | null>(null);
    const [error, setError] = useState('');
    const cancelled = useRef(false);

    useEffect(() => {
        cancelled.current = false;
        return () => {
            cancelled.current = true;
        };
    }, []);

    const run = async (): Promise<void> => {
        setDone(0);
        setError('');
        try {
            const file = new ExportFile(options, { changes: intervals < total, intervals: intervals > 0 });
            // what happens meanwhile does not belong to the file
            const until = end ?? Date.now();
            let from = start;
            let offset = 0;
            let count = 0;
            for (;;) {
                const { result, limit } = await api.rawEntries({
                    id,
                    start: from,
                    end: until,
                    sort: 'asc',
                    limit: PAGE,
                    offset,
                    noTotal: true,
                });
                if (cancelled.current) {
                    return;
                }
                file.add(result);
                count += result.length;
                setDone(count);
                if (result.length < limit) {
                    break;
                }
                // go on at the time of the last entry, after the ones already read at this time
                const last = result[result.length - 1].ts;
                const same = result.filter(entry => entry.ts === last).length;
                offset = last === from ? offset + same : same;
                from = last;
            }
            file.download(exportName(id, start, end));
            onClose();
        } catch (e) {
            if (!cancelled.current) {
                setDone(null);
                setError(e instanceof Error ? e.message : String(e));
            }
        }
    };

    const select = <K extends keyof ExportOptions>(
        key: K,
        label: string,
        items: [value: ExportOptions[K], text: string][],
    ): React.JSX.Element => (
        <TextField
            select
            fullWidth
            size="small"
            margin="dense"
            label={label}
            value={options[key]}
            disabled={done !== null}
            onChange={e => setOptions({ ...options, [key]: e.target.value })}
        >
            {items.map(([value, text]) => (
                <MenuItem
                    key={value}
                    value={value}
                >
                    {text}
                </MenuItem>
            ))}
        </TextField>
    );

    return (
        <Dialog
            open
            onClose={onClose}
            maxWidth="xs"
            fullWidth
        >
            <DialogTitle>{I18n.t('Export the values')}</DialogTitle>
            <DialogContent>
                <Typography variant="body2">{name}</Typography>
                <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ mb: 1 }}
                >
                    {start === undefined && end === undefined
                        ? I18n.t('All values')
                        : [
                              start === undefined ? '' : I18n.t('from %s', formatTimestamp(start)),
                              end === undefined ? '' : I18n.t('until %s', formatTimestamp(end)),
                          ]
                              .filter(Boolean)
                              .join(' ')}
                    {': '}
                    {I18n.t('%s entries', formatNumber(total, 0))}
                </Typography>
                {select('format', I18n.t('Format'), [
                    ['csv', 'CSV'],
                    ['json', 'JSON'],
                ])}
                {options.format === 'csv' ? (
                    <>
                        {select('separator', I18n.t('Column separator'), [
                            [';', I18n.t('Semicolon (;)')],
                            [',', I18n.t('Comma (,)')],
                            ['\t', I18n.t('Tab')],
                        ])}
                        {select('decimal', I18n.t('Decimal separator'), [
                            [',', I18n.t('Comma (,)')],
                            ['.', I18n.t('Point (.)')],
                        ])}
                    </>
                ) : null}
                {done !== null ? (
                    <>
                        <LinearProgress
                            variant="determinate"
                            value={total ? Math.min(100, (done / total) * 100) : 0}
                            sx={{ mt: 2 }}
                        />
                        <Typography variant="caption">
                            {I18n.t('%s of %s', formatNumber(done, 0), formatNumber(Math.max(done, total), 0))}
                        </Typography>
                    </>
                ) : null}
                {error ? <Alert severity="error">{error}</Alert> : null}
            </DialogContent>
            <DialogActions>
                <Button
                    variant="contained"
                    disabled={done !== null}
                    onClick={() => void run()}
                >
                    {I18n.t('Export')}
                </Button>
                <Button onClick={onClose}>{I18n.t('Cancel')}</Button>
            </DialogActions>
        </Dialog>
    );
}
