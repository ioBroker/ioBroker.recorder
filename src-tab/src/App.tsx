import React from 'react';
import { StyledEngineProvider, ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { Box, Tab, Tabs } from '@mui/material';
import {
    AdminConnection,
    GenericApp,
    I18n,
    Loader,
    type GenericAppProps,
    type GenericAppState,
} from '@iobroker/gui-components';

import { RecorderApi } from './api';
import { Comparison } from './components/Comparison';
import { DataBrowser } from './components/DataBrowser';
import { Runs } from './components/Runs';
import { TimeMachine } from './components/TimeMachine';

import enLang from './i18n/en.json';
import deLang from './i18n/de.json';
import esLang from './i18n/es.json';
import frLang from './i18n/fr.json';
import itLang from './i18n/it.json';
import nlLang from './i18n/nl.json';
import plLang from './i18n/pl.json';
import ptLang from './i18n/pt.json';
import ruLang from './i18n/ru.json';
import ukLang from './i18n/uk.json';
import zhCnLang from './i18n/zh-cn.json';

const PAGES = ['time', 'runs', 'compare', 'data'] as const;
type Page = (typeof PAGES)[number];
const PAGE_LABELS: Record<Page, string> = {
    time: 'Time machine',
    runs: 'Runs',
    compare: 'Comparison',
    data: 'Data',
};

interface AppState extends GenericAppState {
    ready: boolean;
    page: Page;
    /** Pages that were opened: they stay as they are while another one is shown */
    opened: Page[];
}

const PAGE_KEY = 'recorder.page';

/** The admin tab "Recorder" (time machine, runs, comparison and data browser): `GenericApp` supplies socket, theme, language and instance */
export default class App extends GenericApp<GenericAppProps, AppState> {
    private api: RecorderApi | null = null;

    public constructor(props: GenericAppProps) {
        super(props, {
            ...props,
            // @ts-expect-error the settings declare an instance of the connection, the class is expected
            Connection: AdminConnection,
            translations: {
                en: enLang,
                de: deLang,
                es: esLang,
                fr: frLang,
                it: itLang,
                nl: nlLang,
                pl: plLang,
                pt: ptLang,
                ru: ruLang,
                uk: ukLang,
                'zh-cn': zhCnLang,
            },
            bottomButtons: false,
            // the tab reads everything through sendTo: no need to load all objects
            doNotLoadAllObjects: true,
        });
        const stored = window.localStorage.getItem(PAGE_KEY);
        const page: Page = PAGES.find(name => name === stored) ?? 'time';
        this.state = { ...this.state, ready: false, page, opened: [page] };
    }

    public override onConnectionReady(): void {
        this.api = new RecorderApi(this.socket, `${this.adapterName}.${this.instance}`);
        this.setState({ ready: true });
    }

    private openPage(page: Page): void {
        window.localStorage.setItem(PAGE_KEY, page);
        this.setState({ page, opened: [...new Set([...this.state.opened, page])] });
    }

    private renderPages(api: RecorderApi): React.JSX.Element {
        const { page, opened } = this.state;
        const style = (name: Page): React.CSSProperties => ({
            flexGrow: 1,
            minHeight: 0,
            display: page === name ? 'block' : 'none',
        });
        return (
            <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
                <Tabs
                    value={page}
                    onChange={(_e, value: Page) => this.openPage(value)}
                    variant="scrollable"
                    sx={{ borderBottom: 1, borderColor: 'divider', flexShrink: 0 }}
                >
                    {PAGES.map(name => (
                        <Tab
                            key={name}
                            value={name}
                            label={I18n.t(PAGE_LABELS[name])}
                        />
                    ))}
                </Tabs>
                {opened.includes('time') ? (
                    <div style={style('time')}>
                        <TimeMachine api={api} />
                    </div>
                ) : null}
                {opened.includes('runs') ? (
                    <div style={style('runs')}>
                        <Runs
                            api={api}
                            visible={page === 'runs'}
                        />
                    </div>
                ) : null}
                {opened.includes('compare') ? (
                    <div style={style('compare')}>
                        <Comparison
                            api={api}
                            visible={page === 'compare'}
                        />
                    </div>
                ) : null}
                {opened.includes('data') ? (
                    <div style={style('data')}>
                        <DataBrowser
                            api={api}
                            visible={page === 'data'}
                        />
                    </div>
                ) : null}
            </Box>
        );
    }

    public override render(): React.JSX.Element {
        return (
            <StyledEngineProvider injectFirst>
                <ThemeProvider theme={this.state.theme}>
                    <CssBaseline />
                    {this.state.ready && this.api ? (
                        this.renderPages(this.api)
                    ) : (
                        <Loader themeType={this.state.themeType} />
                    )}
                </ThemeProvider>
            </StyledEngineProvider>
        );
    }
}
