import { I18n } from '@iobroker/gui-components';

import type { RawEntry } from '../api';

export type ExportFormat = 'csv' | 'json';
export type ExportSeparator = ';' | ',' | '\t';
export type ExportDecimal = '.' | ',';

export interface ExportOptions {
    format: ExportFormat;
    separator: ExportSeparator;
    decimal: ExportDecimal;
}

/** The byte order mark makes Excel read the file as UTF-8 */
const UTF8_BOM = '\uFEFF';

/**
 * Column and decimal separator a spreadsheet in the language of the admin most likely expects. Excel decides by the
 * regional settings of the computer, so this is only the preselection.
 */
export function defaultSeparators(): Pick<ExportOptions, 'separator' | 'decimal'> {
    const language = I18n.getLanguage();
    return language === 'en' || language === 'zh-cn'
        ? { separator: ',', decimal: '.' }
        : { separator: ';', decimal: ',' };
}

/** Local time as in the exports of history, sql and influxdb: "2026-12-25 07:12:45.123" */
function timeText(ts: number): string {
    const date = new Date(ts);
    const pad = (value: number, size = 2): string => String(value).padStart(size, '0');
    return (
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    );
}

type Column = [name: string, value: (entry: RawEntry) => unknown];

/** The columns both kinds of entries have are named as in the exports of history, sql and influxdb */
const TIME: Column[] = [
    ['ts', e => e.ts],
    ['time', e => timeText(e.ts)],
    ['val', e => e.val],
];
const INTERVAL: Column[] = [
    ['min', e => e.min],
    ['max', e => e.max],
    ['last', e => e.last],
];
const CHANGE: Column[] = [
    ['ack', e => e.ack],
    ['from', e => e.from],
    ['user', e => e.user],
    ['script', e => e.c],
];

/** Builds the text of a file from the entries, which come page by page */
export class ExportFile {
    private readonly chunks: string[];
    private readonly columns: Column[];
    private count = 0;

    /**
     * @param options format and separators
     * @param kinds what the period contains
     * @param kinds.changes single values
     * @param kinds.intervals 5 minute intervals
     */
    public constructor(
        private readonly options: ExportOptions,
        kinds: { changes: boolean; intervals: boolean },
    ) {
        this.columns = [...TIME, ...(kinds.intervals ? INTERVAL : []), ...(kinds.changes ? CHANGE : [])];
        this.chunks =
            options.format === 'csv'
                ? [`${UTF8_BOM}${this.columns.map(([name]) => name).join(options.separator)}\r\n`]
                : ['['];
    }

    public add(entries: RawEntry[]): void {
        if (!entries.length) {
            return;
        }
        if (this.options.format === 'csv') {
            this.chunks.push(entries.map(entry => this.toLine(entry)).join(''));
        } else {
            // `storeState` of history, sql and influxdb takes such a list
            const items = entries.map(({ ts, val, ack, from, user, c, min, max, last }) =>
                JSON.stringify({ ts, val, ack, from, user, c, min, max, last }),
            );
            this.chunks.push(`${this.count ? ',' : ''}\n${items.join(',\n')}`);
        }
        this.count += entries.length;
    }

    private toLine(entry: RawEntry): string {
        const { separator } = this.options;
        return `${this.columns.map(([name, value]) => this.toField(value(entry), name !== 'ts')).join(separator)}\r\n`;
    }

    private toField(value: unknown, withDecimal: boolean): string {
        if (value === undefined || value === null) {
            return '';
        }
        let text = typeof value === 'string' ? value : JSON.stringify(value);
        if (typeof value === 'number' && withDecimal && this.options.decimal === ',') {
            text = text.replace('.', ',');
        }
        // RFC 4180
        return text.includes(this.options.separator) || /["\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }

    /** Hands the file over to the browser */
    public download(name: string): void {
        const { format } = this.options;
        const parts = format === 'json' ? [...this.chunks, this.count ? '\n]\n' : ']\n'] : this.chunks;
        const type = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json';
        const url = URL.createObjectURL(new Blob(parts, { type }));
        const link = document.createElement('a');
        link.href = url;
        link.download = `${name}.${format}`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        // the browser reads the file only after the click
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
}

/** `<id>[_<first day>][_<last day>]` without the characters a file system may not like */
export function exportName(id: string, start: number | undefined, end: number | undefined): string {
    const days = [start, end].filter(ts => ts !== undefined).map(ts => timeText(ts).slice(0, 10));
    return [id.replace(/[^\w.-]+/g, '_'), ...days].join('_');
}
