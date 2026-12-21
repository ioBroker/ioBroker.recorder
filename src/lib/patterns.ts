/** Converts an ioBroker ID pattern with `*` as wildcard to a regular expression */
export function patternToRegExp(pattern: string): RegExp {
    const escaped = pattern
        .trim()
        .split('*')
        .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*');
    return new RegExp(`^${escaped}$`);
}

/** Matches object IDs against a list of patterns */
export class PatternList {
    private readonly regExps: RegExp[];
    /** The patterns without wildcard: each names exactly one object */
    private readonly ids: Set<string>;

    public constructor(patterns: string[] | undefined) {
        const list = (patterns || []).filter(p => p?.trim());
        this.regExps = list.map(p => patternToRegExp(p));
        this.ids = new Set(list.map(p => p.trim()).filter(p => !p.includes('*')));
    }

    public get isEmpty(): boolean {
        return !this.regExps.length;
    }

    public matches(id: string): boolean {
        return this.regExps.some(r => r.test(id));
    }

    /** Whether a pattern without wildcard names this object */
    public names(id: string): boolean {
        return this.ids.has(id);
    }
}
