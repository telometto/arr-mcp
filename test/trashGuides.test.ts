import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { components as Radarr } from '../src/services/generated/radarr.ts';
import type { components as Sonarr } from '../src/services/generated/sonarr.ts';
import { beforeEach, onTestFinished, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { ConfigSchema } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { LogStore } from '../src/core/logs.ts';
import { Runtime } from '../src/core/runtime.ts';
import { TrashGuides, type ScanDeadline } from '../src/services/trashGuides.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { rpcPayload } from '../scripts/lib/rpc.ts';
import { jsonResponse, serving } from './helpers/serve.ts';

const token = 'a'.repeat(64);
const raw = 'https://raw.githubusercontent.com/TRaSH-Guides/Guides/master/docs/json';

beforeEach(() => {
    vi.stubEnv('ARR_MCP_TRASH_GUIDES', undefined);
    return () => { vi.unstubAllEnvs(); };
});

function client(...args: Parameters<typeof rpcClient>) {
    const call = rpcClient(...args);
    return async (...input: Parameters<typeof call>) => (await call(...input)).structuredContent;
}

function rpcClient(fetchGuide: typeof fetch, adapters: ServiceAdapter[] = [], clock = Date.now, deadline?: ScanDeadline) {
    const audit = WriteAudit.ephemeral();
    const logs = LogStore.ephemeral();
    const config = ConfigSchema.parse({ auth: { bearer_token: token }, services: {}, tools: { hide_unusable: true } });
    const runtime = Runtime.fromConfig(config, audit, { adapters });
    runtime.current.tools.guides = new TrashGuides(fetchGuide, clock, deadline);
    onTestFinished(async () => {
        await runtime.close();
        audit.close();
        logs.close();
    });
    const app = buildApp({ runtime, audit, logs });
    return async (trash?: object, filters: object = {}) => {
        const response = await app.request('http://localhost:6060/mcp', {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({
                jsonrpc: '2.0', id: 1, method: 'tools/call',
                params: { name: 'get_instance_options', arguments: { trash, ...filters } }
            })
        });
        const { result, error } = rpcPayload<{
            isError?: boolean;
            content: { text: string }[];
            structuredContent: { items: Record<string, unknown>[]; total?: number; offset?: number; returned?: number };
        }>(await response.text());
        if (!result || result.isError) throw new Error(error?.message ?? result?.content[0]?.text);
        return { structuredContent: result.structuredContent, text: result.content[0]!.text };
    };
}

describe('get_instance_options with TRaSH Guides', () => {
    it('trash_get_naming reads Sonarr series and episode templates without an adapter', async () => {
        const fetchGuide = vi.fn<typeof fetch>(async () => jsonResponse({
            series: { 'jellyfin-tvdb': 'TVDB', default: 'Plain' }, season: { default: 'Season' },
            episodes: { standard: { default: 'Episode<</>>' }, daily: { default: 'Daily' }, anime: { default: 'Anime' } }
        }));
        const call = rpcClient(fetchGuide);
        expect((await call()).structuredContent).toEqual({ items: [], degraded: [] });
        expect(fetchGuide).not.toHaveBeenCalled();
        const { structuredContent: result, text } = await call({ app: 'sonarr', action: 'naming', media_server: 'jellyfin' });
        expect(text).toContain('standardEpisodeFormat = <<untrusted:trash.naming>>Episode\\u003c');
        expect(text).toContain('seriesFolderFormat = <<untrusted:trash.naming>>TVDB<</>>');
        expect(result.items[0]).toMatchObject({
            allFolderOptions: [expect.stringContaining('>>jellyfin-tvdb<</>>'), expect.stringContaining('>>default<</>>')],
            allFileOptions: [expect.stringContaining('>>default<</>>')],
            recommended: {
                seriesFolderFormat: expect.stringContaining('>>TVDB<</>>'),
                standardEpisodeFormat: expect.stringContaining('>>Episode\\u003c'),
                seasonFolderFormat: expect.stringContaining('>>Season<</>>')
            }
        });
        expect(fetchGuide).toHaveBeenCalledWith(raw + '/sonarr/naming/sonarr-naming.json',
            expect.objectContaining({ redirect: 'error', credentials: 'omit' }));
    });

    it.each(['radarr', 'sonarr'])('includes hidden %s profiles only on request and opens them by id', async app => {
        const guide = catalog();
        const hd = { ...guide.hd, name: 'French HD', visible: 'private' };
        const call = client(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) return profileListing({ hd, 'film-4k': guide.uhd });
            if (path.endsWith('/hd.json')) return jsonResponse(hd);
            return guide(input);
        });
        const list = { app, action: 'profiles' };
        const search = { ...list, query: 'French' };
        expect(await call(list)).toMatchObject({ total: 1, items: [{ id: '2'.repeat(32) }] });
        expect(await call(search)).toMatchObject({ total: 0, items: [] });

        const found = await call({ ...search, include_hidden: true });
        expect(found).toMatchObject({ total: 1, items: [{ id: '1'.repeat(32) }] });
        expect(await call({ ...list, include_hidden: true, limit: 1 })).toMatchObject({
            total: 2, returned: 1, items: found.items
        });
        const detail = await call({ app, action: 'profile', profile: found.items[0]!.id });
        expect(detail.items[0]).toMatchObject({ name: expect.stringContaining('>>French HD<</>>') });
        expect(await call({ ...search, include_hidden: false })).toMatchObject({ total: 0, items: [] });
    });

    it.each(['radarr', 'sonarr'])('trash_list_profiles search opens the right %s trash_get_profile with score overrides', async app => {
        const call = client(catalog());
        const listed = await call({ app, action: 'profiles', query: 'High' });
        expect(listed).toMatchObject({ total: 1, offset: 0, returned: 1, truncated: false });
        expect(await call({ app, action: 'profiles', limit: 1, offset: 1 })).toMatchObject({
            total: 2, offset: 1, returned: 1, truncated: true, items: listed.items
        });
        expect(await call({ app, action: 'profiles', query: 'no match' })).toMatchObject({
            total: 0, offset: 0, returned: 0, truncated: false, items: []
        });
        const { id } = listed.items[0]!;
        expect(id).toBe('2'.repeat(32));
        const detail = await call({ app, action: 'profile', profile: id });
        expect(detail).not.toHaveProperty('returned');
        expect(detail.items[0]).toMatchObject({
            id, name: expect.stringContaining('>>Film: UHD<</>>'),
            customFormats: [{ score: 0, name: expect.stringContaining('>>HDR<</>>') }]
        });
        expect(await call({ app, action: 'profile', profile: 'film-4k' })).toEqual(detail);
        await expect(call({ app, action: 'profile', profile: '../oops' })).rejects.toThrow(/not found/i);
    });
});

it('renders only the requested rows with their guide ids and keeps the structured page intact', async () => {
    const call = rpcClient(catalog());
    const page = await call({ app: 'radarr', action: 'formats', limit: 1, offset: 1 });
    const id = 'b'.repeat(32);
    const name = '<<untrusted:trash.format>>DTS<</>>';
    expect(page.structuredContent).toEqual({
        app: 'radarr', action: 'formats', degraded: [], total: 2, offset: 1, returned: 1, truncated: true,
        items: [{ id, name, categories: ['audio'], defaultScore: null }]
    });
    expect(page.text.split('\n')).toEqual(['Radarr formats, 1 of 2 (offset 1).', `${name} (${id}), audio, no default score`]);

    const profiles = { app: 'radarr', action: 'profiles' };
    expect((await call({ ...profiles, query: 'absent' })).text).toBe('Radarr profiles, 0 of 0.');
    const listed = await call({ ...profiles, query: 'High' });
    const profile = '2'.repeat(32);
    expect(listed.structuredContent.items[0]!.id).toBe(profile);
    expect(listed.text.split('\n')).toEqual(['Radarr profiles, 1 of 1.', `<<untrusted:trash.profile>>Film: UHD<</>> (${profile})`]);
    const detail = await call({ app: 'radarr', action: 'profile', profile });
    expect(detail.text).toContain('Cutoff = <<untrusted:trash.quality>>WEB 1080p<</>>');
    expect(detail.text).toContain('<<untrusted:trash.format>>HDR<</>> = 0');
});

// Small responses for the quality-profile, base-cf and cf-groups schemas in Guides/schemas.
// Display names, filenames and ids deliberately differ. No guide data is bundled.
const audioGroup = {
    trash_id: '3'.repeat(32), name: 'Audio', default: 'true',
    quality_profiles: { include: { HD: '1'.repeat(32) } },
    custom_formats: [{ name: 'DTS', trash_id: 'b'.repeat(32), required: true }]
};

function catalog(
    formats: string | Record<string, string> | null = 'a'.repeat(32), hdId = '1'.repeat(32),
    groups: Record<string, object> = { 'audio-formats': { ...audioGroup, default: 'false' } },
    audio = audioFormat
) {
    const makeProfile = (uhd: boolean) => ({
        trash_id: uhd ? '2'.repeat(32) : hdId, name: uhd ? 'Film: UHD' : 'HD',
        trash_description: uhd ? 'High resolution' : 'Regular', trash_score_set: uhd ? 'custom' : undefined,
        upgradeAllowed: true, cutoff: 'WEB 1080p', minFormatScore: 0, cutoffFormatScore: 100, minUpgradeFormatScore: 1,
        items: [
            { name: 'Bluray-1080p', allowed: true },
            { name: 'WEB 1080p', allowed: true, items: ['WEBRip-1080p', 'WEBDL-1080p'] }
        ],
        formatItems: typeof formats === 'string' ? { HDR: formats } : formats ?? {}
    });
    const hd = makeProfile(false);
    const uhd = makeProfile(true);
    const serve = vi.fn<typeof fetch>(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/quality-profiles')) return profileListing({ hd, 'film-4k': uhd });
        if (path.endsWith('/cf')) return jsonResponse(files('hdr', ['audio', audio]));
        if (path.endsWith('/cf-groups')) return jsonResponse(files(...Object.entries(groups)));
        if (path.includes('/cf-groups/')) return jsonResponse(groups[path.split('/').at(-1)!.slice(0, -5)]);
        if (path.endsWith('/hdr.json')) return jsonResponse(hdrFormat);
        if (path.endsWith('/audio.json')) return jsonResponse(audio);
        if (path.endsWith('/film-4k.json')) return jsonResponse(uhd);
        if (path.endsWith('/hd.json')) return jsonResponse(hd);
        return jsonResponse({}, 404);
    });
    return Object.assign(serve, { hd, uhd });
}

function profileListing(profiles: Record<string, unknown>) {
    return jsonResponse(files(...Object.entries(profiles)));
}

function pairedListing(first: ReturnType<typeof catalog>, second: ReturnType<typeof catalog>) {
    return profileListing({ hd: first.hd, 'film-4k': second.uhd });
}

function numberedProfiles(slugs: string[]) {
    const { hd } = catalog(null);
    return Object.fromEntries(slugs.map((slug, i) => [slug, { ...hd, trash_id: i.toString(16).repeat(32) }]));
}

const aliasFormat = { trash_id: 'a'.repeat(32), name: 'Alias', trash_scores: { default: 99 } };
const duplicateAudio = { trash_id: 'a'.repeat(32), name: 'Audio', trash_scores: { default: 99 } };
const hdrFormat = { trash_id: 'a'.repeat(32), name: 'HDR', trash_scores: { default: 20, custom: 0 } };
const audioFormat = { trash_id: 'b'.repeat(32), name: 'DTS' };
const scoredAudio = { ...audioFormat, trash_scores: { custom: 600 } };

function files(...entries: (string | [string, unknown])[]) {
    return entries.map(entry => {
        const [name, body] = typeof entry === 'string'
            ? [entry, entry === 'hdr' ? hdrFormat : entry === 'audio' ? audioFormat : {}] as const
            : entry;
        const bytes = Buffer.from(JSON.stringify(body));
        const sha = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
        return { type: 'file', name: name + '.json', sha };
    });
}

it.each(['radarr', 'sonarr'])('trash_list_custom_formats filters %s by category and keeps missing scores distinct', async app => {
    const call = client(catalog());
    expect((await call({ app, action: 'formats' })).items).toMatchObject([{ defaultScore: 20 }, { defaultScore: null }]);
    expect((await call({ app, action: 'formats', category: 'audio' })).items).toMatchObject([
        { name: expect.stringContaining('>>DTS<</>>'), categories: ['audio'] }
    ]);
    await expect(call({ app, action: 'formats', category: 'invented' })).rejects.toThrow();
});

it.each([true, false])('refreshes a stale format list once for a new streaming member (available: %s)', async available => {
    const base = catalog();
    const group = { trash_id: '3'.repeat(32), custom_formats: [{ trash_id: audioFormat.trash_id }] };
    let listings = 0;
    const guides = new TrashGuides(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cf') && (++listings === 1 || !available)) return jsonResponse(files('hdr'));
        if (path.endsWith('/cf-groups')) return jsonResponse(files(['streaming-services-general', group]));
        if (path.endsWith('/streaming-services-general.json')) return jsonResponse(group);
        return base(input);
    });
    await guides.profile('radarr', 'hd');
    const results = Promise.all([guides.formats('radarr', 'streaming'), guides.formats('radarr', 'streaming')]);
    if (available) {
        for (const page of await results) expect(page).toMatchObject([{ id: audioFormat.trash_id }]);
    } else await expect(results).rejects.toThrow(/missing custom format/i);
    expect(listings).toBe(2);
});

it.each([['radarr', 'BCORE'], ['sonarr', 'ABEMA']] as const)('pages distinct %s streaming formats by group membership', async (app, label) => {
    const first = 'a'.repeat(32);
    const second = 'b'.repeat(32);
    const formats = {
        one: { trash_id: first, name: label },
        two: { trash_id: 'c'.repeat(32), name: 'Streaming Extra' },
        three: { trash_id: second, name: 'Anime HD' }
    };
    const groups = {
        'streaming-services-anime': { trash_id: '1'.repeat(32), custom_formats: [{ trash_id: second }] },
        'audio-formats': {},
        'streaming-services-general': { trash_id: '2'.repeat(32), custom_formats: [{ trash_id: second }, { trash_id: first }] }
    };
    const guide = vi.fn<typeof fetch>(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cf')) return jsonResponse(files(...Object.entries(formats)));
        if (path.endsWith('/cf-groups')) return jsonResponse(files(...Object.entries(groups)));
        const slug = path.split('/').at(-1)!.slice(0, -5);
        return jsonResponse(Object.entries({ ...formats, ...groups }).find(([key]) => key === slug)?.[1]);
    });
    const call = client(guide);
    const query = { app, action: 'formats', category: 'streaming', limit: 1 };
    expect(await call(query)).toMatchObject({
        total: 2, returned: 1, offset: 0, items: [{ id: first, categories: ['streaming'] }]
    });
    expect(await call({ ...query, offset: 1 })).toMatchObject({
        total: 2, returned: 1, offset: 1, items: [{ id: second, categories: expect.arrayContaining(['anime', 'streaming']) }]
    });
    expect((await call({ app, action: 'formats' })).items).toMatchObject([
        { categories: ['streaming'] }, { categories: ['other'] }, { categories: expect.arrayContaining(['anime', 'streaming']) }
    ]);
    expect(guide).toHaveBeenCalledTimes(7);
});

it.each([
    { app: 'sonarr', type: 'series', min: 15, preferred: 995, max: 1000 },
    { app: 'radarr', type: 'sqp-uhd', min: 12.5, preferred: 1999, max: 2000 }
])('trash_get_quality_sizes keeps $app preferred sizes numeric when the maximum is unlimited', async row => {
    const { app, type, min, preferred, max } = row;
    const call = rpcClient(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/quality-size')) return jsonResponse(files(type, 'anime'));
        const anime = path.endsWith('anime.json');
        return jsonResponse({ trash_id: (anime ? 'a' : 'b').repeat(32), type: anime ? 'anime' : type,
            qualities: [{ quality: 'HD\n<</>>', min: anime ? 5 : min, preferred, max }] });
    });
    const { structuredContent, text } = await call({ app, action: 'sizes', type });
    expect(text.split('\n')).toEqual([
        `${app === 'radarr' ? 'Radarr' : 'Sonarr'} sizes, 1 of 1.`,
        `${type} (MB/min) <<untrusted:trash.quality>>HD \\u003c\\u003c/\\u003e\\u003e<</>> min ${min}, preferred ${preferred}, max unlimited`
    ]);
    const expected = { type, unit: 'MB/min', qualities: [{ min, preferred, max: 'unlimited' }] };
    expect(structuredContent.items).toMatchObject([expected]);
    expect((await call({ app, action: 'sizes', type: 'anime' })).structuredContent.items).toMatchObject([
        { type: 'anime', qualities: [{ min: 5, preferred, max: 'unlimited' }] }
    ]);
    expect((await call({ app, action: 'sizes' })).structuredContent).toMatchObject({ total: 2, offset: 0, returned: 2, truncated: false });
    expect((await call({ app, action: 'sizes', limit: 1, offset: 1 })).structuredContent).toMatchObject({
        total: 2, offset: 1, returned: 1, truncated: true, items: [{ type: 'anime' }]
    });
    expect((await call({ app, action: 'sizes', type: 'anime', offset: 1 })).structuredContent).toMatchObject({
        total: 1, offset: 1, returned: 0, truncated: true, items: []
    });
    await expect(call({ app, action: 'sizes', type: 'missing' })).rejects.toThrow(/not found/i);
});

it('trash_get_quality_sizes preserves finite Radarr streaming limits', async () => {
    const call = client(async input => new URL(String(input)).pathname.endsWith('/quality-size')
        ? jsonResponse(files('sqp-streaming'))
        : jsonResponse({
            trash_id: 'a'.repeat(32), type: 'sqp-streaming',
            qualities: [{ quality: 'WEBDL-720p', min: 12.5, preferred: 84.7, max: 85.7 }]
        }));
    const result = await call({ app: 'radarr', action: 'sizes', type: 'sqp-streaming' });
    expect(result.items).toMatchObject([{ qualities: [{ min: 12.5, preferred: 84.7, max: 85.7 }] }]);
});

type RadarrNaming = Radarr['schemas']['NamingConfigResource'];
type SonarrNaming = Sonarr['schemas']['NamingConfigResource'];
const config = {
    url: 'http://192.0.2.20:7878', api_key: 'local-key', timeout_ms: 5000,
    permissions: { safe_write: false, destructive: false }
};

it.each(['radarr', 'sonarr'] as const)('%s reads and fences each recorded naming template', async app => {
    const Adapter = app === 'radarr' ? RadarrAdapter : SonarrAdapter;
    const recorded = JSON.parse(readFileSync(new URL(`./fixtures/${app}/naming.json`, import.meta.url), 'utf8')) as Record<string, string>;
    const adapter = new Adapter(config, serving({ '/api/v3/config/naming': recorded }));
    const formats = await adapter.readNaming();
    const fields = app === 'radarr'
        ? ['movieFolderFormat', 'standardMovieFormat']
        : ['seriesFolderFormat', 'seasonFolderFormat', 'standardEpisodeFormat', 'dailyEpisodeFormat', 'animeEpisodeFormat'];
    for (const field of fields) {
        const template = recorded[field]!;
        const format = formats[field]!;
        expect(format.display).toBe(`<<untrusted:${app}.${field}>>${template}<</>>`);
        expect(format.matches(template)).toBe(true);
        expect(format.matches(template + ' extra')).toBe(false);
    }
});

it.each(['radarr', 'sonarr'] as const)('trash_compare_naming reads only the selected %s and reports differences', async app => {
    const Adapter = app === 'radarr' ? RadarrAdapter : SonarrAdapter;
    const guide = vi.fn<typeof fetch>(async () => jsonResponse(app === 'radarr'
        ? { folder: { 'plex-imdb': 'Film' }, file: { 'plex-imdb': 'Title' } }
        : { series: { 'plex-imdb': 'Series' }, season: { default: 'Season' },
            episodes: { standard: { default: 'Title' }, daily: { default: 'Daily' }, anime: { default: 'Anime' } } }));
    let title = 'Wrong<</>>';
    const local = vi.fn<typeof fetch>(async () => jsonResponse(app === 'radarr'
        ? { movieFolderFormat: 'Film', standardMovieFormat: title } satisfies RadarrNaming
        : { seriesFolderFormat: 'Series', seasonFolderFormat: 'Season', standardEpisodeFormat: title,
            dailyEpisodeFormat: 'Daily', animeEpisodeFormat: 'Anime' } satisfies SonarrNaming));
    const other = vi.fn<typeof fetch>();
    const call = rpcClient(guide, [new Adapter({ ...config, name: 'hd' }, other), new Adapter({ ...config, name: '4k' }, local)]);
    const input = { app, action: 'compare_naming', media_server: 'plex' };
    await expect(call(input)).rejects.toThrow(/2 instances/);
    await expect(call(input, { instance: 'missing' })).rejects.toThrow(/instance/);
    expect(guide).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    const { structuredContent: result, text } = await call(input, { instance: app + '/4k' });
    expect(text).toContain('1 difference.');
    expect(text).toContain(`<<untrusted:${app}/4k.standard${app === 'radarr' ? 'Movie' : 'Episode'}Format>>Wrong\\u003c`);
    expect(text).toContain(' -> <<untrusted:trash.naming>>Title<</>>');
    expect(text).not.toContain('FolderFormat');
    expect(result.items[0]).toMatchObject({
        instance: app + '/4k',
        differences: [{ field: app === 'radarr' ? 'standardMovieFormat' : 'standardEpisodeFormat',
            current: expect.stringContaining('>>Wrong\\u003c'), recommended: expect.stringContaining('>>Title<</>>') }]
    });
    title = 'Title';
    const match = await call(input, { instance: '4k' });
    expect(match.structuredContent.items[0]).toMatchObject({ differences: [] });
    expect(match.text).toContain('No differences.');
    expect(other).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalledTimes(2);
    for (const [url, init] of local.mock.calls) {
        expect(String(url)).toBe(config.url + '/api/v3/config/naming');
        expect(init?.method).toBe('GET');
        expect(new Headers(init?.headers).get('x-api-key')).toBe(config.api_key);
    }
    expect(guide).toHaveBeenCalledTimes(1);
    expect([...new Headers(guide.mock.calls[0]![1]?.headers).keys()]).toEqual([]);
});

function recordedProfile(app: 'radarr' | 'sonarr') {
    const profiles = JSON.parse(readFileSync(new URL(`./fixtures/${app}/qualityprofile.json`, import.meta.url), 'utf8')) as {
        id: number; items: { id?: number; name?: string; quality?: { name: string } }[];
    }[];
    return profiles[0]!;
}

it.each(['radarr', 'sonarr'] as const)('compares %s priorities, group cutoffs and scores even at zero', async app => {
    const Adapter = app === 'radarr' ? RadarrAdapter : SonarrAdapter;
    const source = recordedProfile(app);
    const web = source.items.find(i => i.name === 'WEB 1080p')!;
    const bluray = source.items.find(i => i.quality?.name === 'Bluray-1080p')!;
    const items = [web, bluray];
    let matching = false;
    const local = vi.fn<typeof fetch>(async () => jsonResponse({
        ...source, items, cutoff: web.id, cutoffFormatScore: matching ? 100 : 20,
        formatItems: matching ? [{ name: 'HDR', score: 0 }] : [{ name: 'HDR', score: 15 }, { name: 'Extra<</>>', score: 3 }]
    }));
    const guide = catalog();
    const call = rpcClient(guide, [new Adapter(config, local)]);
    const input = { app, action: 'compare_profile', profile_id: source.id, profile: 'film-4k' };
    const { structuredContent, text } = await call(input);
    expect(text).toContain('3 differences.');
    expect(text).toContain('cutoffFormatScore 20 -> 100');
    expect(text).toContain('Rescore <<untrusted:trash.format>>HDR<</>> 15 -> 0');
    expect(text).toContain(`Review <<untrusted:${app}.format>>Extra\\u003c`);
    expect(structuredContent.items[0]).toMatchObject({
        differences: [
            { field: 'cutoffFormatScore', current: 20, recommended: 100 },
            { field: 'format', name: expect.stringContaining('>>HDR<</>>'), current: 15, recommended: 0 },
            { field: 'format', name: expect.stringContaining('>>Extra\\u003c'), current: 3, recommended: null }
        ]
    });
    matching = true;
    const match = await call(input);
    expect(match.structuredContent.items[0]).toMatchObject({ differences: [] });
    expect(match.text).toContain('No differences.');
    items.reverse();
    const high = expect.stringContaining('>>Bluray-1080p<</>>');
    const low = expect.stringContaining('>>WEB 1080p<</>>');
    const reordered = await call(input);
    expect(reordered.text).toContain('qualityOrder');
    expect(reordered.text).toContain(' -> <<untrusted:trash.quality>>Bluray-1080p<</>>');
    expect(reordered.structuredContent.items[0]).toMatchObject({
        differences: [{ field: 'qualityOrder', current: [low, high], recommended: [high, low] }]
    });
    expect(local).toHaveBeenCalledTimes(3);
    // The first comparison checks both base directories against the group listing.
    expect(guide).toHaveBeenCalledTimes(9);
    for (const [url, init] of local.mock.calls) {
        expect(String(url)).toBe(config.url + '/api/v3/qualityprofile/' + source.id);
        expect(init?.method).toBe('GET');
    }
});

it('scores required group members once for the included profile', async () => {
    const source = recordedProfile('radarr');
    const profile = '2'.repeat(32);
    const audio = {
        ...audioGroup,
        quality_profiles: { include: { 'Different label': profile } },
        custom_formats: [
            { name: 'DTS', trash_id: 'b'.repeat(32), required: true },
            { name: 'HDR', trash_id: 'a'.repeat(32), required: true }
        ]
    };
    const guide = catalog(undefined, undefined, { 'audio-formats': audio }, scoredAudio);
    const call = client(guide, [new RadarrAdapter(config, async () => jsonResponse({ ...source, formatItems: [] }))]);
    // A cached streaming-only list must not hide the other groups.
    await call({ app: 'radarr', action: 'formats' });
    const result = await call({ app: 'radarr', action: 'compare_profile', profile_id: source.id, profile });
    const differences = result.items[0]!.differences as { field: string }[];
    expect(differences.filter(d => d.field === 'format')).toMatchObject([
        { name: expect.stringContaining('>>HDR<</>>'), action: 'add', recommended: 0 },
        { name: expect.stringContaining('>>DTS<</>>'), action: 'add', recommended: 600 }
    ]);
});

it.each(['hdr-formats-hdr', 'renamed'])('keeps HDR conditional and skips optional formats in %s', async slug => {
    const source = recordedProfile('radarr');
    const hdr = {
        name: 'HDR<</>>', trash_id: 'ef20e67b95a381fb3bc6d1f06ea24f46', default: 'true',
        trash_description: 'For HDR equipment<</>>',
        quality_profiles: { include: { HD: '1'.repeat(32) } },
        custom_formats: [
            { name: 'HDR', trash_id: 'a'.repeat(32), required: true },
            { name: 'DTS', trash_id: 'b'.repeat(32), required: false }
        ]
    };
    const guide = catalog({}, undefined, {
        [slug]: hdr, 'audio-formats': { ...audioGroup, default: 'false' }
    });
    const formatItems: { name: string; score: number }[] = [];
    const call = rpcClient(guide, [new RadarrAdapter(config, async () => jsonResponse({ ...source, formatItems }))]);
    const input = { app: 'radarr', action: 'compare_profile', profile_id: source.id, profile: 'hd' };
    const response = await call(input);
    expect(response.text).toContain('Conditional');
    expect(response.text).toContain('<<untrusted:trash.description>>For HDR equipment\\u003c');
    expect(response.text).toContain('<<untrusted:trash.format>>HDR<</>> missing -> 20');
    const missing = response.structuredContent.items[0]!;
    expect(missing.differences).not.toContainEqual(expect.objectContaining({ field: 'format' }));
    expect(missing.conditional).toMatchObject([{
        name: expect.stringContaining('>>HDR<</>>'), current: null, recommended: 20,
        group: expect.stringContaining('>>HDR\\u003c'), description: expect.stringContaining('>>For HDR equipment\\u003c')
    }]);
    formatItems.push({ name: 'HDR', score: 20 });
    const match = (await call(input)).structuredContent.items[0]!;
    expect(match.differences).not.toContainEqual(expect.objectContaining({ field: 'format' }));
    expect(match.conditional).toEqual([]);
});

it.each([
    ['sonarr', '7e1724c5da59e7474803ad25be98f6a3', true],
    ['radarr', 'feee39414cb4052dbc55d8752f87e211', true],
    ['radarr', audioGroup.trash_id, false]
] as const)('classifies required members by %s group id %s after a rename', async (app, id, conditional) => {
    const source = recordedProfile(app);
    const Adapter = app === 'radarr' ? RadarrAdapter : SonarrAdapter;
    const guide = catalog(null, undefined, { renamed: { ...audioGroup, trash_id: id } });
    const call = client(guide, [new Adapter(config, async () => jsonResponse({ ...source, formatItems: [] }))]);
    const result = await call({ app, action: 'compare_profile', profile_id: source.id, profile: 'hd' });
    const member = expect.objectContaining({ name: expect.stringContaining('>>DTS<</>>') });
    const item = result.items[0]!;
    expect(item.conditional).toEqual(conditional ? [member] : []);
    if (conditional) expect(item.differences).not.toContainEqual(member);
    else expect(item.differences).toContainEqual(member);
});

it('keeps a suggested Sonarr default separate from required score changes', async () => {
    const source = recordedProfile('sonarr');
    const guide = catalog(undefined, undefined, {
        'audio-formats': {
            ...audioGroup, quality_profiles: { include: { UHD: '2'.repeat(32) } },
            custom_formats: [{ name: 'DTS', trash_id: 'b'.repeat(32), required: false, default: true }]
        }
    }, scoredAudio);
    const call = client(guide, [new SonarrAdapter(config, async () => jsonResponse({
        ...source, formatItems: [{ name: 'DTS', score: 40 }, { name: 'HDR', score: 0 }]
    }))]);
    const result = await call({ app: 'sonarr', action: 'compare_profile', profile_id: source.id, profile: 'film-4k' });
    expect(result.items[0]!.differences).not.toContainEqual(expect.objectContaining({ field: 'format' }));
    expect(result.items[0]!.conditional).toMatchObject([{
        name: expect.stringContaining('>>DTS<</>>'), current: 40, recommended: 600
    }]);
});

function gate() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
}

describe('guide request isolation', () => {
    it.each(['during group download', 'after detail', 'after formats'])('keeps one revision when guides change %s', async mode => {
        const audio = { ...audioFormat, trash_scores: { default: 42 } };
        const first = catalog(undefined, undefined, { 'streaming-services-audio': { ...audioGroup, default: 'false' } }, audio);
        const second = catalog(null, undefined, { 'streaming-services-audio': audioGroup }, audio);
        let revision = first;
        const guide = vi.fn<typeof fetch>(async input => {
            if (mode === 'during group download' && String(input).endsWith('/cf-groups/streaming-services-audio.json')) revision = second;
            return revision(input);
        });
        const calls = profileLookups(guide);
        if (mode === 'after detail') await calls.detail('hd');
        if (mode === 'after formats') await calls.formats();
        if (mode !== 'during group download') revision = second;
        const result = await calls.compare('hd');
        const differences = result.items[0]!.differences as { field: string; action?: string }[];
        expect(differences.filter(d => d.field === 'format' && d.action !== 'review')).toMatchObject([
            { name: expect.stringContaining('>>DTS<</>>'), recommended: 42 }
        ]);
        expect(calls.local).toHaveBeenCalledTimes(1);
        guide.mockClear();
        expect(await calls.compare('hd')).toEqual(result);
        expect(guide).not.toHaveBeenCalled();
    });

    it('checks cached scores when only formats change before the first comparison', async () => {
        const serve = catalog();
        const revised = { ...hdrFormat, trash_scores: { default: 42 } };
        let changed = false;
        const calls = profileLookups(async input => {
            const path = new URL(String(input)).pathname;
            if (changed && path.endsWith('/cf')) return jsonResponse(files(['hdr', revised], 'audio'));
            if (changed && path.endsWith('/hdr.json')) return jsonResponse(revised);
            return serve(input);
        });
        expect((await calls.detail('hd')).items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
        changed = true;
        expect((await calls.compare('hd')).items[0]?.differences).toContainEqual(
            expect.objectContaining({ field: 'format', recommended: 42 })
        );
    });

    it('stops after a second group mismatch and refreshes the whole comparison on the next call', async () => {
        const listed = catalog();
        const changed = catalog(undefined, undefined, { 'audio-formats': audioGroup });
        let changes = 0;
        const calls = profileLookups(async input => {
            if (String(input).endsWith('/cf-groups/audio-formats.json') && ++changes <= 2) return changed(input);
            return listed(input);
        });
        await expect(calls.compare('hd')).rejects.toThrow(/group changed/i);
        expect(changes).toBe(2);
        expect(calls.local).toHaveBeenCalledTimes(1);
        await calls.compare('hd');
        expect(listed.mock.calls.filter(([url]) => String(url).endsWith('/hd.json'))).toHaveLength(3);
    });

    it('reloads incomplete comparison groups while accepting minimal streaming data', async () => {
        const slug = 'streaming-services-general';
        const minimal = { trash_id: audioGroup.trash_id, custom_formats: [{ trash_id: audioFormat.trash_id }] };
        let serve = catalog(null, undefined, { [slug]: minimal });
        const calls = profileLookups(input => serve(input));
        expect((await calls.formats()).items).toContainEqual(expect.objectContaining({
            id: audioFormat.trash_id, categories: expect.arrayContaining(['streaming'])
        }));
        await expect(calls.compare('hd')).rejects.toThrow(/invalid guide data/i);
        serve = catalog(null, undefined, { [slug]: audioGroup });
        expect((await calls.compare('hd')).items[0]?.unscored).toContainEqual(expect.stringContaining('>>DTS<</>>'));
    });

    it.each([true, false])('refreshes missing group scores within the comparison retry (available: %s)', async available => {
        const serve = catalog(undefined, undefined, { 'audio-formats': audioGroup });
        let listings = 0;
        let listingsAtFirstGroup: number | undefined;
        const calls = profileLookups(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/audio-formats.json')) listingsAtFirstGroup ??= listings;
            if (path.endsWith('/cf')) {
                listings++;
                // Keep the directory stable until the group reveals the missing DTS entry.
                if (listingsAtFirstGroup === undefined || !available) return jsonResponse(files('hdr'));
            }
            return serve(input);
        });
        await calls.detail('hd');
        const comparison = calls.compare('hd');
        if (available) {
            expect((await comparison).items[0]?.unscored).toContainEqual(expect.stringContaining('>>DTS<</>>'));
        } else await expect(comparison).rejects.toThrow(/missing custom format/i);
        // Each attempt checks its format directory against the group listing.
        expect(listingsAtFirstGroup).toBe(2);
        expect(listings).toBe(4);
        expect(calls.local).toHaveBeenCalledTimes(1);
    });

    it('counts failures from the first format scan against the retry', async () => {
        const serve = catalog();
        let requests = 0;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) return jsonResponse(files('hdr', 'a', 'b', 'c', 'd'));
            if (path.includes('/cf/')) return new Response(null, { status: ++requests === 1 ? 503 : 502 });
            return serve(input);
        });
        await expect(guides.profile('radarr', 'hd')).rejects.toMatchObject({ kind: 'UpstreamError', status: 503 });
        expect(requests).toBe(6);
    });

    it('keeps the first server error when the single retry also fails', async () => {
        const serve = catalog();
        let requests = 0;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) return jsonResponse(files('hdr'));
            if (path.endsWith('/hdr.json')) return new Response(null, { status: ++requests === 1 ? 503 : 502 });
            return serve(input);
        });
        await expect(guides.profile('radarr', 'hd')).rejects.toMatchObject({ kind: 'UpstreamError', status: 503 });
        expect(requests).toBe(2);
    });

    describe.each(['detail', 'compare'] as const)('%s during a profile recheck', action => {
        it.each([
            'corrected', 'confirmed by another list', 'still duplicated', 'new evidence', 'new evidence later cleared'
        ])('checks the same dispute after a concurrent 503 (%s)', async mode => {
            const duplicate = catalog(null, '2'.repeat(32));
            const unique = catalog(null);
            const other = catalog(null, '3'.repeat(32)).hd;
            const started = gate();
            const finish = gate();
            let phase: 'initial' | 'recheck' | 'alias' | 'confirmed' = 'initial';
            const calls = profileLookups(async input => {
                const path = new URL(String(input)).pathname;
                const revision = phase === 'initial' || mode === 'still duplicated' ? duplicate : unique;
                if (path.endsWith('/quality-profiles')) {
                    if (phase === 'alias') return profileListing({ 'film-4k': duplicate.uhd, alias: duplicate.hd });
                    return profileListing({ hd: revision.hd, 'film-4k': revision.uhd, other });
                }
                if (path.endsWith('/other.json')) {
                    return phase === 'recheck' ? new Response(null, { status: 503 }) : jsonResponse(other);
                }
                if (path.endsWith('/alias.json')) return jsonResponse(duplicate.hd);
                if (phase === 'recheck' && path.endsWith('/hd.json')) {
                    started.release();
                    await finish.wait;
                }
                return revision(input);
            });
            await expect(calls.list()).rejects.toThrow(/invalid guide data/i);
            phase = 'recheck';
            const pending = calls[action]('film-4k');
            await started.wait;
            try {
                await expect(calls.detail('other')).rejects.toThrow(/HTTP 503/);
                phase = 'alias';
                if (mode === 'new evidence' || mode === 'new evidence later cleared') {
                    await expect(calls.list()).rejects.toThrow(/invalid guide data/i);
                }
                if (mode === 'confirmed by another list' || mode === 'new evidence later cleared') {
                    phase = 'confirmed';
                    expect((await calls.list()).items).toHaveLength(3);
                }
            } finally {
                finish.release();
            }
            if (mode === 'corrected' || mode === 'confirmed by another list') {
                await expect(pending).resolves.toMatchObject({ items: [{ id: unique.uhd.trash_id }] });
            } else await expect(pending).rejects.toThrow(/invalid guide data/i);
            // The expired listing cannot clear the evidence for later readers.
            if (phase === 'alias') await expect(calls.detail('film-4k')).rejects.toThrow(/invalid guide data/i);
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
        });
    });

    it.each(['profile', 'compare_profile'])('bounds failed format downloads across a %s lookup', async action => {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        const serve = catalog();
        let requests = 0;
        const call = client(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) return jsonResponse(files('hdr', ...Array.from({ length: 499 }, (_, i) => String(i))));
            if (path.includes('/cf/')) return new Response(null, { status: ++requests === 1 ? 503 : 502 });
            return serve(input);
        }, [new RadarrAdapter(config, local)]);
        const comparison = action === 'compare_profile';
        const query = { app: 'radarr', action, profile: 'hd', ...comparison && { profile_id: record.id } };
        await expect(call(query)).rejects.toThrow(/upstream error.*HTTP 503/);
        expect(requests).toBeLessThanOrEqual(11); // Six failures plus up to five already in flight.
        expect(local).toHaveBeenCalledTimes(comparison ? 1 : 0);
        for (const [, init] of local.mock.calls) expect(init?.method).toBe('GET');
    });

    it('finds a renamed format after an isolated server error on its old filename', async () => {
        const serve = catalog();
        const call = client(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) return jsonResponse(files('hdr', ['renamed', hdrFormat]));
            if (path.endsWith('/hdr.json')) return new Response(null, { status: 503 });
            if (path.endsWith('/renamed.json')) return serve(raw + '/radarr/cf/hdr.json');
            return serve(input);
        });
        const result = await call({ app: 'radarr', action: 'profile', profile: 'hd' });
        expect(result.items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
    });

    it.each([
        ['Forbidden', 'UpstreamError'], ['Secondary rate limit', 'RateLimited']
    ])('stops starting files before the HTTP 403 body arrives (%s)', async (message, kind) => {
        const reading = gate();
        const body = gate();
        let requests = 0;
        const guides = new TrashGuides(async input => {
            const bodyFor = (i: number) => ({ trash_id: String(i).padStart(32, '0'), name: 'Format ' + i });
            if (new URL(String(input)).pathname.endsWith('/cf')) {
                return jsonResponse(files(...Array.from({ length: 30 }, (_, i): [string, unknown] => [String(i), bodyFor(i)])));
            }
            const index = requests++;
            if (!index) return new Response(new ReadableStream({
                async pull(controller) {
                    reading.release();
                    await body.wait;
                    controller.enqueue(new TextEncoder().encode(JSON.stringify({ message })));
                    controller.close();
                }
            }), { status: 403 });
            await tick();
            return jsonResponse(bodyFor(index));
        });
        const pending = guides.formats('radarr').catch((err: unknown) => err);
        await reading.wait;
        await tick();
        await tick();
        const beforeRelease = requests;
        body.release();
        const error = await pending;
        expect(error).toMatchObject({ kind, status: 403, message: expect.not.stringContaining(message) });
        expect(beforeRelease).toBe(6);
        expect(requests).toBe(6);
    });

    describe.each(['detail', 'compare', 'formats'] as const)('%s during a GitHub refusal', action => {
        it.each([
            ['Forbidden', /upstream error.*HTTP 403/i],
            ['Secondary rate limit', /rate limited.*HTTP 403/i]
        ] as const)('waits for the 403 body despite a changed sibling (%s)', async (message, error) => {
            const shared = { name: 'Shared', trash_id: 'c'.repeat(32), trash_scores: { default: 17 } };
            const serve = catalog({ HDR: hdrFormat.trash_id, Audio: audioFormat.trash_id, Shared: shared.trash_id });
            const film = { ...serve.uhd, formatItems: { Shared: shared.trash_id } };
            const reading = gate();
            const body = gate();
            const finish = gate();
            let listings = 0;
            let downloads = 0;
            const calls = profileLookups(async (input, init) => {
                const path = new URL(String(input)).pathname;
                if (path.endsWith('/quality-profiles')) return profileListing({ hd: serve.hd, 'film-4k': film });
                if (path.endsWith('/film-4k.json')) return jsonResponse(film);
                if (path.endsWith('/cf')) {
                    listings++;
                    return jsonResponse(files('hdr', 'audio', ['shared', shared]));
                }
                if (path.endsWith('/shared.json')) {
                    downloads++;
                    await finish.wait;
                    init?.signal?.throwIfAborted();
                    return jsonResponse(shared);
                }
                if (listings === 1 && path.endsWith('/hdr.json')) {
                    return new Response(new ReadableStream({
                        async pull(controller) {
                            reading.release();
                            await body.wait;
                            controller.enqueue(new TextEncoder().encode(JSON.stringify({ message })));
                            controller.close();
                        }
                    }), { status: 403 });
                }
                if (listings === 1 && path.endsWith('/audio.json')) {
                    await reading.wait;
                    await tick();
                    return jsonResponse({ ...audioFormat, name: 'Changed' });
                }
                return serve(input);
            });
            let settled = false;
            const pending = calls[action]('hd').catch((err: unknown) => err).finally(() => { settled = true; });
            await reading.wait;
            // This lookup needs only the shared file and must survive the other scan's refusal.
            const other = calls.detail('film-4k');
            await tick();
            await tick();
            const early = settled;
            body.release();
            const result = await pending;
            finish.release();
            expect((await other).items[0]).toMatchObject({ customFormats: [{ score: 17 }] });
            expect(downloads).toBe(1);
            expect(early).toBe(false);
            // The independent formats list needs one check before it can supply scores.
            expect(listings).toBe(action === 'formats' ? 2 : 1);
            expect(result).toMatchObject({ message: expect.stringMatching(error) });
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
        });
    });

    it.each(['detail', 'compare'] as const)('prefers a filename to a different profile name for %s', async action => {
        const { hd, uhd } = catalog(null);
        const alpha = { ...hd, name: 'Beta' };
        const beta = { ...uhd, name: 'Gamma' };
        const calls = profileLookups(async input => {
            const path = new URL(String(input)).pathname;
            if (path.includes('/cf-groups')) return catalog()(input);
            if (path.endsWith('/quality-profiles')) return profileListing({ alpha, beta });
            return jsonResponse(path.endsWith('/alpha.json') ? alpha : beta);
        });
        const listed = await calls.list();
        expect((await calls[action]('Beta')).items[0]).toMatchObject({ id: beta.trash_id });
        const id = String(listed.items[0]!.id);
        expect((await calls[action](id)).items[0]).toMatchObject({ id: alpha.trash_id });
    });

    it.each(['detail', 'compare'] as const)('resolves %s display names independently of listing order', async action => {
        const serve = catalog(null);
        const first = { ...serve.hd, name: 'Deluxe' };
        for (const name of ['DELUXE', 'Deluxe']) {
            const second = { ...serve.uhd, name, visible: 'private' };
            for (const entries of [{ first, second }, { second, first }]) {
                const calls = profileLookups(async input => {
                    const path = new URL(String(input)).pathname;
                    if (path.endsWith('/quality-profiles')) return profileListing(entries);
                    if (path.endsWith('/first.json')) return jsonResponse(first);
                    if (path.endsWith('/second.json')) return jsonResponse(second);
                    return serve(input);
                });
                if (name === 'DELUXE') {
                    expect((await calls[action](name)).items[0]?.id).toBe(second.trash_id);
                    expect((await calls[action]('Deluxe')).items[0]?.id).toBe(first.trash_id);
                } else await expect(calls[action](name)).rejects.toThrow(/ambiguous.*id/i);
                await expect(calls[action]('deluxe')).rejects.toThrow(/ambiguous.*id/i);
                expect((await calls[action](second.trash_id)).items[0]?.id).toBe(second.trash_id);
            }
        }
    });

    it.each([true, false])('matches profile filenames by exact case before folding (uppercase first: %s)', async upperFirst => {
        const serve = catalog(null);
        const call = client(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) {
                const { hd, uhd } = serve;
                return profileListing(upperFirst ? { HD: uhd, hd } : { hd, HD: uhd });
            }
            if (path.endsWith('/HD.json')) return serve(raw + '/radarr/quality-profiles/film-4k.json');
            return serve(input);
        });
        const detail = (profile: string) => call({ app: 'radarr', action: 'profile', profile });
        const lower = await detail('hd');
        const upper = await detail(' HD ');
        expect(lower.items[0]?.id).toBe('1'.repeat(32));
        expect(upper.items[0]?.id).toBe('2'.repeat(32));
        await expect(detail('Hd')).rejects.toThrow(/ambiguous.*use the id/i);
        expect(await detail('1'.repeat(32))).toEqual(lower);
        expect(await detail('2'.repeat(32))).toEqual(upper);
    });

    describe.each(['detail', 'compare'] as const)('%s with an id-shaped profile key', action => {
        const key = 'a'.repeat(32);
        const upper = key.toUpperCase();
        const mixed = 'A' + key.slice(1);
        const { hd, uhd } = catalog(null);
        const display = { ...hd, name: key, trash_id: '3'.repeat(32) };

        function lookup(entries: Record<string, typeof hd>) {
            return profileLookups(async input => {
                const path = new URL(String(input)).pathname;
                if (path.includes('/cf-groups')) return catalog()(input);
                if (path.endsWith('/quality-profiles')) return profileListing(entries);
                return jsonResponse(entries[path.split('/').at(-1)!.slice(0, -5)]);
            })[action];
        }

        it.each([true, false])('checks exact case after an id miss (uppercase first: %s)', async upperFirst => {
            const read = lookup(upperFirst ? { display, [upper]: hd, [key]: uhd } : { [key]: uhd, [upper]: hd, display });
            expect((await read(key)).items[0]?.id).toBe(uhd.trash_id);
            expect((await read(upper)).items[0]?.id).toBe(hd.trash_id);
            await expect(read(mixed)).rejects.toThrow(/ambiguous.*use the id/i);
        });

        it('prefers an id to colliding filenames and a unique folded filename to a display name', async () => {
            const byId = lookup({ [upper]: hd, [key]: uhd, match: { ...display, trash_id: key } });
            expect((await byId(mixed)).items[0]?.id).toBe(key);
            expect((await lookup({ display, [upper]: hd })(key)).items[0]?.id).toBe(hd.trash_id);
            expect((await lookup({ display })(key)).items[0]?.id).toBe(display.trash_id);
        });
    });

    it('rejects a duplicate profile id across filename lookups without preloading other profiles', async () => {
        const duplicate = catalog(null, '2'.repeat(32));
        const guide = vi.fn<typeof fetch>(input => duplicate(input));
        const guides = new TrashGuides(guide);
        await expect(guides.profile('radarr', 'hd')).resolves.toMatchObject({ id: '2'.repeat(32) });
        expect(guide).toHaveBeenCalledTimes(2);
        await expect(guides.profile('radarr', 'film-4k')).rejects.toThrow(/invalid guide data/i);
        expect(guide).toHaveBeenCalledTimes(3);
        await expect(guides.profile('radarr', 'film-4k')).rejects.toThrow(/invalid guide data/i);
        guide.mockImplementation(catalog(null));
        await expect(guides.profile('radarr', 'film-4k')).resolves.toMatchObject({ id: '2'.repeat(32) });
        await expect(guides.profile('radarr', 'hd')).resolves.toMatchObject({ id: '1'.repeat(32) });
    });

    it('requires a successful full read after dispute history exceeds 500 filenames', async () => {
        const many = Array.from({ length: 500 }, (_, i) => 'alias-' + i);
        const first = catalog(null);
        const second = catalog(null, '2'.repeat(32));
        const unique = catalog(null, '3'.repeat(32));
        let listings = 0;
        let now = 0;
        let otherReads = 0;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) {
                if (++listings === 1) return profileListing(Object.fromEntries(many.map(name => [name, first.hd])));
                return (listings === 2 ? second : unique)(input);
            }
            if (listings === 1) return first(raw + '/radarr/quality-profiles/hd.json');
            if (path.endsWith('/film-4k.json')) {
                otherReads++;
                if (listings === 3) return new Response(null, { status: 503 });
            }
            return listings === 2 ? second(input) : unique(input);
        }, () => now);

        await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
        // At the limit, an unrelated filename still needs only its own file.
        await guides.profile('radarr', 'hd');
        expect(otherReads).toBe(0);
        await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
        await expect(guides.profile('radarr', 'hd')).rejects.toThrow(/HTTP 503/);
        await expect(guides.profile('radarr', 'hd')).resolves.toMatchObject({ id: '3'.repeat(32) });
        expect(otherReads).toBe(3);

        now = 3_600_001;
        await guides.profile('radarr', 'hd');
        expect(listings).toBe(5);
        expect(otherReads).toBe(3);
    });

    it.each([false, true])('compares evidence across concurrent full profile rechecks (new duplicate: %s)', async newDuplicate => {
        const unique = catalog(null);
        const duplicate = catalog(null, unique.uhd.trash_id);
        const aliases = Object.fromEntries(Array.from({ length: 500 }, (_, i) => ['alias-' + i, unique.hd]));
        const started = gate();
        const finish = gate();
        let phase: 'aliases' | 'duplicate' | 'recheck' | 'new' | 'confirmed' = 'aliases';
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (phase === 'aliases') {
                return path.endsWith('/quality-profiles') ? profileListing(aliases) : jsonResponse(unique.hd);
            }
            if (phase === 'duplicate') return duplicate(input);
            if (phase === 'new') {
                if (path.endsWith('/quality-profiles')) return profileListing({ 'film-4k': duplicate.uhd, extra: duplicate.hd });
                if (path.endsWith('/extra.json')) return jsonResponse(duplicate.hd);
            }
            if (path.endsWith('/cf')) return new Response(null, { status: 503 });
            if (phase === 'recheck' && path.endsWith('/hd.json')) {
                started.release();
                await finish.wait;
            }
            return unique(input);
        });

        // Two disputed ids together exceed the filename limit and force a full check.
        await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
        phase = 'duplicate';
        await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
        phase = 'recheck';
        const pending = guides.profile('radarr', 'film-4k');
        await started.wait;
        try {
            await expect(guides.formats('radarr')).rejects.toThrow(/HTTP 503/);
            if (newDuplicate) {
                phase = 'new';
                await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
            }
            phase = 'confirmed';
            expect(await guides.profiles('radarr')).toHaveLength(2);
        } finally {
            finish.release();
        }
        if (newDuplicate) await expect(pending).rejects.toThrow(/invalid guide data/i);
        else await expect(pending).resolves.toMatchObject({ id: unique.uhd.trash_id });
    });

    it('rejects a retired lookup once settlements for more than 500 ids have displaced its history', async () => {
        const unique = catalog(null);
        const started = gate();
        const finish = gate();
        let now = 0;
        let duplicates: Record<string, typeof unique.hd> | undefined;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (duplicates) {
                if (path.endsWith('/quality-profiles')) return profileListing(duplicates);
                return jsonResponse(duplicates[path.split('/').at(-1)!.slice(0, -5)]);
            }
            if (!now && path.endsWith('/hd.json')) {
                started.release();
                await finish.wait;
            }
            return unique(input);
        }, () => now);

        const pending = guides.profile('radarr', 'hd');
        await started.wait;
        try {
            // Settle each batch before adding more disputes so pending filenames never overflow.
            for (const offset of [0, 250, 500]) {
                now += 3_600_001;
                duplicates = {};
                for (let i = offset; i < Math.min(offset + 250, 501); i++) {
                    const row = { ...unique.hd, trash_id: i.toString(16).padStart(32, '0') };
                    duplicates['a' + i] = duplicates['b' + i] = row;
                }
                await expect(guides.profiles('radarr')).rejects.toThrow(/invalid guide data/i);
                duplicates = undefined;
                expect(await guides.profiles('radarr')).toHaveLength(2);
            }
        } finally {
            finish.release();
        }
        await expect(pending).rejects.toThrow(/invalid guide data/i);
    });

    it.each(['full list', 'both files', 'duplicate persists'])('checks late evidence from an expired profile listing (%s)', async mode => {
        const duplicate = catalog(null, '2'.repeat(32));
        const moved = catalog(null);
        const scored = catalog();
        const oldStarted = gate();
        const finishOld = gate();
        const scoreStarted = gate();
        const finishScore = gate();
        let now = 0;
        const guide = vi.fn<typeof fetch>(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) {
                const hd = now < 3_600_000 || mode === 'duplicate persists' ? duplicate.hd : moved.hd;
                const extra = mode === 'both files' ? { other: { ...hd, trash_id: '3'.repeat(32) } } : {};
                return profileListing({ hd, 'film-4k': scored.uhd, ...extra });
            }
            if (path.endsWith('/hd.json')) return now < 3_600_000 || mode === 'duplicate persists' ? duplicate(input) : moved(input);
            if (path.endsWith('/film-4k.json') && now < 3_600_000) {
                oldStarted.release();
                await finishOld.wait;
            }
            if (path.endsWith('/hdr.json')) {
                scoreStarted.release();
                await finishScore.wait;
            }
            return scored(input);
        });
        const guides = new TrashGuides(guide, () => now);
        await guides.profile('radarr', 'hd');
        now = 3_599_900;
        const stale = expect(guides.profile('radarr', 'film-4k')).rejects.toThrow(/invalid guide data/i);
        await oldStarted.wait;

        now = 3_600_100;
        if (mode === 'both files') await guides.profile('radarr', 'hd');
        const key = mode === 'full list' ? '2'.repeat(32) : 'film-4k';
        const fresh = guides.profile('radarr', key);
        await scoreStarted.wait;
        finishOld.release();
        await stale;
        guide.mockClear();
        finishScore.release();
        if (mode === 'duplicate persists') {
            await expect(fresh).rejects.toThrow(/invalid guide data/i);
            await expect(guides.profile('radarr', key)).rejects.toThrow(/invalid guide data/i);
        } else {
            await expect(fresh).resolves.toMatchObject({ scoreSet: expect.stringContaining('custom'), customFormats: [{ score: 0 }] });
            expect(guide).not.toHaveBeenCalled();
        }
    });

    it.each([false, true])('checks disputed files for readers joining a refresh (duplicate persists: %s)', async persists => {
        const hd = catalog();
        const uhd = catalog({ Another: 'a'.repeat(32), Audio: 'b'.repeat(32) });
        const started = gate();
        const blocked = gate();
        let listings = 0;
        let rechecks = 0;
        const guides = new TrashGuides(async input => {
            const url = String(input);
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(hd, uhd);
            if (url.endsWith('/film-4k.json')) return uhd(input);
            const corrected = { trash_id: 'c'.repeat(32), name: 'HDR' };
            if (url.endsWith('/cf?ref=master')) {
                listings++;
                return jsonResponse(files(
                    ['hdr', listings === 2 && !persists ? corrected : hdrFormat],
                    ['audio', duplicateAudio], ['a-udio', audioFormat]
                ));
            }
            if (url.endsWith('/hdr.json') && listings === 2) {
                rechecks++;
                started.release();
                await blocked.wait;
                if (!persists) return jsonResponse(corrected);
            }
            if (url.endsWith('/audio.json')) {
                return jsonResponse(duplicateAudio);
            }
            if (url.endsWith('/a-udio.json')) return hd(raw + '/radarr/cf/audio.json');
            return hd(input);
        });
        await guides.profile('radarr', 'hd');
        const first = guides.profile('radarr', 'film-4k');
        await started.wait;
        const second = guides.profile('radarr', 'film-4k');
        const results = Promise.allSettled([first, second]);
        await tick();
        blocked.release();
        for (const result of await results) {
            if (persists) expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringMatching(/invalid guide data/i) } });
            else expect(result).toMatchObject({ status: 'fulfilled', value: { customFormats: [{ score: 99 }, { score: null }] } });
        }
        expect(listings).toBe(2);
        expect(rechecks).toBe(1);
    });

    // The old and new video files agree on an id only until refresh. The two
    // audio files still disagree on the score for the same id after refresh.
    function disputedFormats(mode: 'together' | 'overlap' | 'failed listing' | 'failed file' = 'together') {
        const video = 'a'.repeat(32);
        const audio = 'b'.repeat(32);
        const prime = catalog({ Video: video, Audio: audio });
        const picture = { Picture: 'c'.repeat(32) };
        const pictureOnly = catalog(picture, '3'.repeat(32));
        const uhd = catalog({ ...(mode === 'together' ? picture : {}), Sound: 'd'.repeat(32), Another: audio });
        const started = gate();
        const resume = gate();
        let listings = 0;
        const guide: typeof fetch = async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) {
                return profileListing({ hd: prime.hd, 'picture-only': pictureOnly.hd, 'film-4k': uhd.uhd });
            }
            if (path.endsWith('/picture-only.json')) return pictureOnly(raw + '/radarr/quality-profiles/hd.json');
            if (path.endsWith('/film-4k.json')) return uhd(input);
            if (mode === 'overlap' && path.endsWith('/sound.json') && listings === 1) {
                started.release();
                await resume.wait;
            }
            if (path.endsWith('/cf')) {
                listings++;
                if (mode === 'failed listing' && listings === 2) return new Response(null, { status: 503 });
            }
            const bodies = new Map([
                ['video', { name: 'Video', trash_id: listings === 1 ? video : 'e'.repeat(32) }],
                ['audio', { name: 'Audio', trash_id: audio, trash_scores: { default: 10 } }],
                ['picture', { name: 'Picture', trash_id: video }],
                ['p-icture', { name: 'Picture', trash_id: 'c'.repeat(32) }],
                ['sound', { name: 'Sound', trash_id: audio, trash_scores: { default: 99 } }],
                ['s-ound', { name: 'Sound', trash_id: 'd'.repeat(32) }]
            ]);
            if (path.endsWith('/cf')) return jsonResponse(files(...bodies));
            if (mode === 'failed file' && listings === 2 && path.endsWith('/audio.json')) return new Response(null, { status: 503 });
            if (path.includes('/cf/')) return jsonResponse(bodies.get(path.split('/').at(-1)!.slice(0, -5)));
            return prime(input);
        };
        return { ...profileLookups(guide), started, resume, listings: () => listings };
    }

    it('rechecks both duplicate ids when only the first conflict clears on refresh', async () => {
        const { detail, listings } = disputedFormats();
        expect((await detail('hd')).items[0]).toMatchObject({ customFormats: [{}, { score: 10 }] });
        await expect(detail('film-4k')).rejects.toThrow(/invalid guide data/i);
        expect(listings()).toBe(2);
    });

    it('checks a late conflict even when another lookup has already refreshed the listing', async () => {
        const { detail, compare, local, started, resume, listings } = disputedFormats('overlap');
        await detail('hd');
        const pending = compare('film-4k');
        await started.wait;
        try {
            await detail('picture-only');
        } finally {
            resume.release();
        }
        await expect(pending).rejects.toThrow(/invalid guide data/i);
        expect(listings()).toBe(2);
        expect(local).toHaveBeenCalledTimes(1);
    });

    it.each(['failed listing', 'failed file'] as const)('keeps disputed files after a %s during refresh', async mode => {
        const { detail, compare, local, listings } = disputedFormats(mode);
        await detail('hd');
        await expect(detail('film-4k')).rejects.toThrow(/HTTP 503/);
        await expect(compare('film-4k')).rejects.toThrow(/invalid guide data/i);
        expect(listings()).toBe(3);
        expect(local).toHaveBeenCalledTimes(1);
    });

    it('refreshes a cached profile with the formats when an id moves between files', async () => {
        const original = catalog();
        const oldProfile = catalog({ Audio: 'b'.repeat(32) });
        const moved = catalog({ Audio: 'a'.repeat(32) });
        let changed = false;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            const film = changed ? moved : oldProfile;
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(original, film);
            if (url.endsWith('/film-4k.json')) return film(input);
            const renamed = { trash_id: 'a'.repeat(32), name: 'Audio', trash_scores: { default: 9 } };
            if (changed && url.endsWith('/cf?ref=master')) return jsonResponse(files(['audio', renamed]));
            if (changed && url.endsWith('/audio.json')) {
                return jsonResponse(renamed);
            }
            return original(input);
        });
        const { list, detail, compare, local } = profileLookups(guide);
        await list();
        await detail('hd');
        guide.mockClear();
        changed = true;

        const [result, comparison] = await Promise.all([detail('film-4k'), compare('film-4k')]);
        expect(result.items[0]).toMatchObject({ customFormats: [{ id: 'a'.repeat(32), score: 9 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 9 }));
        expect(local).toHaveBeenCalledTimes(1);
        for (const path of ['quality-profiles?ref=master', 'cf?ref=master', 'film-4k.json', 'audio.json']) {
            const reads = guide.mock.calls.filter(([url]) => String(url).endsWith('/' + path));
            const checks = path === 'quality-profiles?ref=master' ? 2 : path === 'cf?ref=master' ? 1 : 0;
            expect(reads).toHaveLength((path === 'audio.json' ? 2 : 1) + checks);
        }
    });

    it.each([
        [401, /upstream error.*HTTP 401/], [403, /rate limited.*HTTP 403/], [429, /rate limited.*HTTP 429/]
    ] as const)('stops before fallback when HTTP %i has a broken body', async (status, error) => {
        const serve = catalog();
        const guide = vi.fn<typeof fetch>(async input => {
            if (String(input).endsWith('/hdr.json')) {
                const body = new ReadableStream({ start(controller) { controller.error(new Error('connection reset')); } });
                return new Response(body, { status, headers: { 'Retry-After': '60' } });
            }
            if (String(input).endsWith('/audio.json')) return serve(raw + '/radarr/cf/hdr.json');
            return serve(input);
        });
        await expect(new TrashGuides(guide).profile('radarr', 'hd')).rejects.toThrow(error);
        expect(guide.mock.calls.some(([url]) => String(url).endsWith('/audio.json'))).toBe(false);
    });

    it('shares one refresh of both catalogs when a profile read spans an older format read', async () => {
        const serve = catalog();
        const started = gate();
        const published = gate();
        let current = false;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            if (url.endsWith('/hd.json')) {
                started.release();
                await published.wait;
            }
            if (!current && url.endsWith('/cf?ref=master')) return jsonResponse(files('audio'));
            return serve(input);
        });
        const call = client(guide, [], () => 0);
        const app = 'radarr';
        const pending = call({ app, action: 'profiles' });
        await started.wait;
        await call({ app, action: 'formats' });
        current = true;
        published.release();
        await pending;

        guide.mockClear();
        const query = { app, action: 'profile', profile: 'hd' };
        const [first, second] = await Promise.all([call(query), call(query)]);
        expect(first.items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
        expect(second).toEqual(first);
        expect(await call(query)).toEqual(first);
        // Check profiles once, then load and check the fresh pair for the missing id.
        for (const folder of ['quality-profiles', 'cf']) {
            const reads = guide.mock.calls.filter(([url]) => String(url).endsWith('/' + folder + '?ref=master'));
            expect(reads).toHaveLength(folder === 'quality-profiles' ? 3 : 1);
        }
    });

    it.each(['radarr', 'sonarr'] as const)('reads only the selected %s profile and its formats on a cold cache', async app => {
        const serve = catalog();
        const guide = vi.fn<typeof fetch>(async input =>
            String(input).endsWith('/audio.json') ? new Response(null, { status: 503 }) : serve(input));
        const call = client(guide);
        const query = { app, action: 'profile', profile: ' Film-4K ' };
        const detail = await call(query);
        expect(detail.items[0]).toMatchObject({ customFormats: [{ id: 'a'.repeat(32), score: 0 }] });
        expect(await call(query)).toEqual(detail);
        expect(guide).toHaveBeenCalledTimes(5);
        expect(guide.mock.calls.map(([url]) => String(url)).filter(url => url.startsWith(raw))).toEqual([
            raw + '/' + app + '/quality-profiles/film-4k.json', raw + '/' + app + '/cf/hdr.json'
        ]);
    });

    it.each([false, true])('withdraws queued formats once a shared download supplies the last id (shared queue: %s)', async shared => {
        const held = Array.from({ length: 6 }, (_, i) => 'held' + i);
        const extra = Array.from({ length: 5 }, (_, i) => 'extra' + i);
        const id = (i: number) => String(i).repeat(32);
        const busy = catalog(Object.fromEntries(held.map((name, i) => [name, id(i)])));
        const alias = catalog({ Renamed: id(0) });
        const other = catalog({ extra0: id(6) }, id(3));
        const first = gate();
        const rest = gate();
        const started: string[] = [];
        const guides = new TrashGuides(async input => {
            const name = new URL(String(input)).pathname.split('/').at(-1)!;
            if (name === 'quality-profiles') return profileListing({ hd: busy.hd, 'film-4k': alias.uhd, other: other.hd });
            if (name === 'hd.json') return busy(input);
            if (name === 'film-4k.json') return alias(input);
            if (name === 'other.json') return other(raw + '/radarr/quality-profiles/hd.json');
            const bodyFor = (i: number, name: string) => ({ name, trash_id: id(i), trash_scores: { default: i } });
            if (name === 'cf') {
                const order = [held[0]!, ...extra, ...held.slice(1)];
                return jsonResponse(files(...order.map((slug): [string, unknown] =>
                    [slug, bodyFor(slug === 'extra0' ? 6 : held.indexOf(slug), slug + '.json')])));
            }
            started.push(name);
            const i = held.indexOf(name.slice(0, -5));
            if (i >= 0) {
                await (i === 0 ? first : rest).wait;
                return jsonResponse(bodyFor(i, name));
            }
            if (shared && name === 'extra0.json') return jsonResponse(bodyFor(6, name));
            return new Response(null, { status: 429 });
        });
        const pending = guides.profile('radarr', 'hd');
        await tick();
        expect(started).toHaveLength(6);
        const lookup = expect(guides.profile('radarr', 'film-4k')).resolves.toMatchObject({ customFormats: [{ score: 0 }] });
        await tick();
        const retained = shared ? guides.profile('radarr', 'other') : undefined;
        await tick();
        first.release();
        rest.release();
        await lookup;
        if (retained) expect(await retained).toMatchObject({ customFormats: [{ score: 6 }] });
        expect(await pending).toMatchObject({ customFormats: held.map((_, score) => ({ score })) });
        expect(started.slice(6)).toEqual(shared ? ['extra0.json'] : []);
    });

    it.each([
        { status: 429, shared: false }, { status: 429, shared: true },
        { status: 403, shared: false }, { status: 403, shared: true }
    ])('drops queued files at HTTP $status headers unless another caller needs them (shared: $shared)', async ({ status, shared }) => {
        const slugs = Array.from({ length: 11 }, (_, i) => 'profile-' + i);
        const profiles = numberedProfiles(slugs);
        const started: string[] = [];
        const blocked = gate();
        const failure = gate();
        const body = gate();
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) return profileListing(profiles);
            const name = path.split('/').at(-1)!;
            started.push(name);
            if (name === 'profile-0.json') {
                await failure.wait;
                if (status === 429) return new Response(null, { status });
                return new Response(new ReadableStream({
                    async pull(controller) {
                        await body.wait;
                        controller.enqueue(new TextEncoder().encode('{"message":"secondary rate limit"}'));
                        controller.close();
                    }
                }), { status });
            }
            await blocked.wait;
            return jsonResponse(profiles[name.slice(0, -5)]);
        });
        const held = Promise.all(slugs.slice(6).map(slug => guides.profile('radarr', slug)));
        await tick();
        expect(started).toHaveLength(5);
        const list = guides.profiles('radarr');
        await tick();
        const lookup = shared ? guides.profile('radarr', 'profile-3') : undefined;
        await tick();
        const refused = expect(list).rejects.toMatchObject({ kind: 'RateLimited', status });
        failure.release();
        await tick();
        blocked.release();
        await Promise.all([held, lookup]);
        await tick();
        const beforeBody = [...started];
        body.release();
        await refused;
        const expected = ['profile-0', ...slugs.slice(6)];
        if (shared) expected.push('profile-3');
        expect(beforeBody.sort()).toEqual(expected.map(slug => slug + '.json').sort());
        expect(started).toHaveLength(expected.length);
    });

    it('shares six slots across overlapping listings and reuses the failed slot', async () => {
        const slugs = Array.from({ length: 12 }, (_, i) => 'profile-' + i);
        const profiles = numberedProfiles(slugs);
        const held = gate();
        let listings = 0;
        let active = 0;
        let peak = 0;
        const downloads: string[] = [];
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) {
                listings++;
                return profileListing(profiles);
            }
            peak = Math.max(peak, ++active);
            try {
                if (listings === 1 && path.endsWith('/profile-5.json')) throw new TypeError('fetch failed');
                if (listings === 2) downloads.push(path.split('/').at(-1)!);
                await held.wait;
                await tick();
                return jsonResponse(profiles[path.split('/').at(-1)!.slice(0, -5)]);
            } finally {
                active--;
            }
        });
        const read = (slug: string) => guides.profile('radarr', slug);
        const pending = Promise.all(slugs.slice(0, 5).map(read));
        await tick();
        expect(active).toBe(5);
        await expect(read(slugs[5]!)).rejects.toMatchObject({ kind: 'Unreachable' });

        const replacement = Promise.all([...slugs, slugs[0]!].map(read));
        await tick();
        expect(listings).toBe(2);
        expect(downloads).toHaveLength(1);
        held.release();
        await Promise.all([pending, replacement]);
        expect(peak).toBe(6);
        expect(downloads.sort()).toEqual(slugs.map(slug => slug + '.json').sort());
    });

    it('skips the format directory entirely for a profile with no custom formats', async () => {
        const guide = catalog(null);
        const call = client(guide);
        const result = await call({ app: 'radarr', action: 'profile', profile: 'hd' });
        expect(result.items[0]).toMatchObject({ customFormats: [] });
        expect(guide).toHaveBeenCalledTimes(2);
    });

    it.each([
        { failure: 'HTTP 503', error: /upstream error.*HTTP 503/ },
        { failure: 'network', error: /unreachable.*GitHub\.$/ }
    ])('finds a renamed format by id despite a late $failure failure in another file', async ({ failure, error }) => {
        const serve = catalog('b'.repeat(32));
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            const renamed = { trash_id: 'b'.repeat(32), name: 'HDR', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', 'broken', ['audio', renamed]));
            if (url.endsWith('/audio.json')) return jsonResponse(renamed);
            if (url.endsWith('/broken.json')) {
                await tick();
                if (failure === 'network') throw new TypeError('fetch failed');
                return new Response(null, { status: 503 });
            }
            return serve(input);
        });
        const call = client(guide);
        const result = await call({ app: 'radarr', action: 'profile', profile: 'Film: UHD' });
        expect(result.items[0]).toMatchObject({ customFormats: [{ id: 'b'.repeat(32), score: 42 }] });
        await expect(call({ app: 'radarr', action: 'formats' })).rejects.toThrow(error);
    });

    it('reuses both a filename match and a renamed format by id until the listing expires', async () => {
        const hdr = 'a'.repeat(32);
        const audio = 'b'.repeat(32);
        const serve = catalog({ HDR: hdr, DTS: audio });
        let now = 0;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            const renamed = { trash_id: audio, name: 'DTS', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', 'broken', ['audio', renamed]));
            if (url.endsWith('/broken.json')) return new Response(null, { status: 503 });
            if (url.endsWith('/audio.json')) return jsonResponse(renamed);
            return serve(input);
        });
        const call = client(guide, [], () => now);
        const query = { app: 'radarr', action: 'profile', profile: 'film-4k' };
        const detail = await call(query);
        expect(detail.items[0]).toMatchObject({ customFormats: [{ id: hdr, score: 0 }, { id: audio, score: 42 }] });
        const faults = () => guide.mock.calls.filter(([url]) => String(url).endsWith('/broken.json'));
        expect(faults()).toHaveLength(1);
        guide.mockClear();
        now = 3_599_999;
        expect(await call(query)).toEqual(detail);
        expect(guide).not.toHaveBeenCalled();
        now++;
        expect(await call(query)).toEqual(detail);
        expect(faults()).toHaveLength(1);
        await expect(call({ app: 'radarr', action: 'formats' })).rejects.toThrow(/upstream error.*HTTP 503/);
    });

    it('rejects a partial score set when the second format is still missing after one retry', async () => {
        const guide = catalog({ HDR: 'a'.repeat(32), DTS: 'c'.repeat(32) });
        const call = client(guide);
        await expect(call({ app: 'sonarr', action: 'profile', profile: 'hd' }))
            .rejects.toThrow(/upstream error.*missing custom format/i);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/hd.json'))).toHaveLength(2);
    });

    function profileLookups(guide: typeof fetch, deadline?: ScanDeadline, clock = () => 0) {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        const call = client(guide, [new RadarrAdapter(config, local)], clock, deadline);
        const app = 'radarr';
        return {
            local,
            list: () => call({ app, action: 'profiles' }),
            formats: () => call({ app, action: 'formats' }),
            detail: (profile: string) => call({ app, action: 'profile', profile }),
            compare: (profile: string) => call({ app, action: 'compare_profile', profile, profile_id: record.id })
        };
    }

    describe.each(['detail', 'compare'] as const)('%s after a score set changes', action => {
        it.each([
            'a partial 503', 'profiles only', 'formats only', 'an empty profile then a list',
            'profiles then formats', 'formats then profiles', 'a cold read', 'overlapping listings'
        ])('reuses a consistent score after %s', async mode => {
            const base = catalog({ HDR: hdrFormat.trash_id, Audio: audioFormat.trash_id });
            const empty = { ...base.hd, formatItems: {} };
            const started = gate();
            const release = gate();
            let revised = false;
            const guide = vi.fn<typeof fetch>(async input => {
                const path = new URL(String(input)).pathname;
                if (mode === 'overlapping listings' && path.endsWith('/quality-profiles')) {
                    started.release();
                    await release.wait;
                }
                const film = { ...base.uhd, trash_score_set: revised ? 'new' : 'old' };
                const hdr = { ...hdrFormat, trash_scores: { default: 2, [film.trash_score_set]: revised ? 98 : 71 } };
                if (path.endsWith('/quality-profiles')) return profileListing({ film, empty });
                if (path.endsWith('/empty.json')) return jsonResponse(empty);
                if (path.endsWith('/film.json')) {
                    if (mode === 'a cold read') revised = true;
                    return jsonResponse(film);
                }
                if (path.endsWith('/cf')) return jsonResponse(files(['hdr', hdr], 'audio'));
                if (path.endsWith('/hdr.json')) return jsonResponse(hdr);
                if (path.endsWith('/audio.json') && mode === 'a partial 503' && !revised) {
                    revised = true;
                    return new Response(null, { status: 503 });
                }
                return base(input);
            });
            const calls = profileLookups(guide);
            if (mode === 'overlapping listings') {
                const profiles = calls.list();
                await started.wait;
                await calls.formats();
                revised = true;
                release.release();
                await profiles;
            } else if (mode !== 'a partial 503' && mode !== 'a cold read') {
                if (mode === 'an empty profile then a list') await calls.detail('empty');
                if (mode.startsWith('formats')) await calls.formats();
                else await calls.list();
                revised = true;
                if (mode === 'profiles then formats') await calls.formats();
                if (mode === 'formats then profiles') await calls.list();
            }
            const result = await calls[action]('film');
            if (action === 'detail') expect(result.items[0]).toMatchObject({ customFormats: [{ score: 98 }, { score: null }] });
            else expect(result.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 98 }));
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
            guide.mockClear();
            expect(await calls[action]('film')).toEqual(result);
            expect(guide).not.toHaveBeenCalled();
        });

        it('stops if the profile listing changes again during the retry', async () => {
            const base = catalog();
            let revision = 0;
            const guide = vi.fn<typeof fetch>(async input => {
                const path = new URL(String(input)).pathname;
                const film = { ...base.uhd, trash_score_set: 'revision-' + revision };
                if (path.endsWith('/quality-profiles')) return profileListing({ film });
                if (path.endsWith('/film.json')) {
                    revision++;
                    return jsonResponse(film);
                }
                return base(input);
            });
            const calls = profileLookups(guide);
            await expect(calls[action]('film')).rejects.toThrow(/upstream error.*profile changed/i);
            expect(revision).toBe(2);
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
            expect(guide.mock.calls.some(([url]) => String(url).endsWith('/hdr.json'))).toBe(false);
        });

        it.each([
            'a format list retry', 'profile expiry', 'format expiry', 'a profile 503',
            'a concurrent 503', 'a late mismatch', 'a profile retry'
        ])('keeps scores together after %s with unchanged format ids', async mode => {
            const started = gate();
            const release = gate();
            const base = catalog();
            let now = 0;
            let revised = false;
            let heldFilm = false;
            const pendingFailure = mode === 'a concurrent 503' || mode === 'a late mismatch';
            const guide = vi.fn<typeof fetch>(async input => {
                const path = new URL(String(input)).pathname;
                const film = { ...base.uhd, trash_score_set: revised ? 'new' : 'old' };
                const hd = { ...base.hd, trash_score_set: 'old' };
                const other = { ...hd, trash_id: '3'.repeat(32) };
                const hdr = { ...hdrFormat, trash_scores: { default: 2, [revised ? 'new' : 'old']: revised ? 98 : 71 } };
                const audio = { ...audioFormat, name: revised ? 'DTS revised' : 'DTS' };
                if (path.endsWith('/quality-profiles')) return profileListing(mode === 'profile expiry' ? { hd, film } : { hd, film, other });
                if (path.endsWith('/hd.json')) return jsonResponse(hd);
                if (path.endsWith('/other.json')) return new Response(null, { status: 503 });
                if (path.endsWith('/film.json')) {
                    if (pendingFailure && !heldFilm) {
                        heldFilm = true;
                        started.release();
                        await release.wait;
                    }
                    return jsonResponse(film);
                }
                if (path.endsWith('/cf')) return jsonResponse(files(['hdr', hdr], ['audio', audio]));
                if (path.endsWith('/hdr.json')) return jsonResponse(hdr);
                if (path.endsWith('/audio.json')) return jsonResponse(audio);
                if (path.includes('/cf-groups')) return base(input);
                throw new Error('unexpected path');
            });
            const calls = profileLookups(guide, undefined, () => now);
            const expiry = mode === 'profile expiry' || mode === 'format expiry';
            if (expiry) {
                if (mode === 'profile expiry') await calls.list();
                else await calls.formats();
                now = 1_800_000;
            }
            const warmFilm = mode === 'a format list retry' || mode === 'format expiry';
            const warm = await calls.detail(warmFilm ? 'film' : 'hd');
            expect(warm.items[0]).toMatchObject({ customFormats: [{ score: 71 }] });
            guide.mockClear();
            revised = true;
            now = expiry ? 3_600_001 : 10_000;
            if (mode === 'a format list retry') await calls.formats();
            if (mode === 'a profile 503') await expect(calls.detail('other')).rejects.toThrow(/503/);
            const pending = calls[action]('film');
            if (pendingFailure) {
                await started.wait;
                try {
                    await expect(calls.detail('other')).rejects.toThrow(/503/);
                    if (mode === 'a late mismatch') await calls.detail('film');
                } finally {
                    release.release();
                }
            }
            const result = await pending;
            const item = result.items[0];
            if (action === 'detail') expect(item).toMatchObject({ customFormats: [{ score: 98 }] });
            else expect(item?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 98 }));
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
            for (const path of ['/quality-profiles', '/cf']) {
                const reads = guide.mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith(path));
                const older = warmFilm ? '/cf' : '/quality-profiles';
                const groupCheck = action === 'compare' && mode !== 'a format list retry' ? 1 : 0;
                expect(reads).toHaveLength((path === older ? 2 : 1) + groupCheck);
            }
            guide.mockClear();
            expect(await calls[action]('film')).toEqual(result);
            expect(guide).not.toHaveBeenCalled();
        });
    });

    it('refreshes both listings once when a new score set uses only cached format ids', async () => {
        let now = 0;
        const serve = catalog();
        const guide = vi.fn<typeof fetch>(async input => {
            const path = new URL(String(input)).pathname;
            const hd = { ...serve.hd, trash_score_set: 'old' };
            const film = { ...serve.uhd, trash_score_set: now ? 'new' : 'old' };
            const hdr = { ...hdrFormat, trash_scores: { default: 2, [now ? 'new' : 'old']: now ? 98 : 71 } };
            if (path.endsWith('/quality-profiles')) return profileListing({ hd, 'film-4k': film });
            if (path.endsWith('/hd.json')) return jsonResponse(hd);
            if (path.endsWith('/film-4k.json')) return jsonResponse(film);
            if (path.endsWith('/cf')) return jsonResponse(files(['hdr', hdr]));
            if (path.endsWith('/hdr.json')) return jsonResponse(hdr);
            return serve(input);
        });
        const { detail, compare, local } = profileLookups(guide, undefined, () => now);
        expect((await detail('hd')).items[0]).toMatchObject({ customFormats: [{ score: 71 }] });
        now = 10_000;
        const [result, comparison] = await Promise.all([detail('film-4k'), compare('film-4k')]);
        expect(result.items[0]).toMatchObject({ customFormats: [{ score: 98 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 98 }));
        expect(local).toHaveBeenCalledTimes(1);
        for (const path of ['quality-profiles?ref=master', 'cf?ref=master', 'film-4k.json', 'hdr.json']) {
            const reads = guide.mock.calls.filter(([url]) => String(url).endsWith('/' + path));
            const groupCheck = path.endsWith('?ref=master') ? 1 : 0;
            expect(reads).toHaveLength((path === 'quality-profiles?ref=master' ? 4 : 2) + groupCheck);
        }
        guide.mockClear();
        expect(await detail('film-4k')).toEqual(result);
        expect(guide).not.toHaveBeenCalled();
    });

    it.each(['detail', 'compare', 'list'] as const)('stops after one %s retry when profile bytes keep changing', async action => {
        const serve = catalog();
        const guide = vi.fn<typeof fetch>(async input => String(input).endsWith('/hd.json')
            ? jsonResponse({ ...serve.hd, name: 'Changed' })
            : serve(input));
        const calls = profileLookups(guide);
        await expect(calls[action]('hd')).rejects.toThrow(/upstream error.*profile changed/i);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/hd.json'))).toHaveLength(2);
        expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
    });

    it.each(['detail', 'compare', 'formats'] as const)('keeps one score revision during a lazy %s read', async action => {
        const hd = catalog();
        const uhd = catalog({ HDR: hdrFormat.trash_id, Audio: audioFormat.trash_id });
        let now = 0;
        const guide = vi.fn<typeof fetch>(async input => {
            const path = new URL(String(input)).pathname;
            const hdr = { ...hdrFormat, trash_scores: { default: now ? 100 : 10 } };
            const audio = { ...audioFormat, trash_scores: { default: now ? 200 : 20 } };
            if (path.endsWith('/cf')) return jsonResponse(files(['hdr', hdr], ['audio', audio]));
            if (path.endsWith('/hdr.json')) return jsonResponse(hdr);
            if (path.endsWith('/audio.json')) return jsonResponse(audio);
            if (path.endsWith('/quality-profiles')) return pairedListing(hd, uhd);
            return path.endsWith('/film-4k.json') ? uhd(input) : hd(input);
        });
        const calls = profileLookups(guide, undefined, () => now);
        expect((await calls.detail('hd')).items[0]).toMatchObject({ customFormats: [{ score: 10 }] });
        expect(guide).toHaveBeenCalledTimes(5);
        now = 60_000;
        const read = () => calls[action]('film-4k');
        const result = await read();
        if (action === 'formats') expect(result.items).toMatchObject([{ defaultScore: 100 }, { defaultScore: 200 }]);
        else if (action === 'detail') expect(result.items[0]).toMatchObject({ customFormats: [{ score: 100 }, { score: 200 }] });
        else {
            expect(result.items[0]?.differences).toEqual(expect.arrayContaining([
                expect.objectContaining({ field: 'format', recommended: 100 }),
                expect.objectContaining({ field: 'format', recommended: 200 })
            ]));
            expect(calls.local).toHaveBeenCalledTimes(1);
        }
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/cf?ref=master'))).toHaveLength(action === 'compare' ? 3 : 2);
        guide.mockClear();
        expect(await read()).toEqual(result);
        expect(guide).not.toHaveBeenCalled();
    });

    it.each(['detail', 'compare', 'formats'] as const)('stops after one %s retry when format bytes keep changing', async action => {
        const serve = catalog();
        const guide = vi.fn<typeof fetch>(async input => {
            if (String(input).endsWith('/hdr.json')) return jsonResponse({ ...hdrFormat, name: 'Changed' });
            return serve(input);
        });
        const calls = profileLookups(guide);
        await expect(calls[action]('hd')).rejects.toThrow(/upstream error.*custom format changed/i);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/cf?ref=master'))).toHaveLength(2);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/hdr.json'))).toHaveLength(2);
    });

    it('checks Git blob ids against the original UTF-8 bytes including the final newline', async () => {
        // Computed with git hash-object --stdin.
        const file = { type: 'file', name: 'video.json', sha: '17f357c5bfd0e39ac6e6245162d9c5ee130c48fc' };
        const body = '{"trash_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","name":"Vidéo"}\n';
        const guide = catalog().mockResolvedValueOnce(jsonResponse([file])).mockResolvedValueOnce(new Response(body));
        expect(await new TrashGuides(guide).formats('radarr')).toMatchObject([{ id: hdrFormat.trash_id }]);
        expect(guide).toHaveBeenCalledTimes(3);
    });

    describe.each(['formats', 'profiles'] as const)('%s listing', action => {
        it.each([undefined, 'bad'])('rejects an unusable blob id (%s)', async sha => {
            const guide = catalog().mockResolvedValueOnce(jsonResponse([{ type: 'file', name: 'hdr.json', sha }]));
            await expect(new TrashGuides(guide)[action]('radarr')).rejects.toThrow(/invalid guide data/i);
            expect(guide).toHaveBeenCalledTimes(1);
        });
    });

    it.each(['detail', 'compare'] as const)('uses an id another lookup resolved while %s waited on a filename', async action => {
        const hd = catalog({ Before: hdrFormat.trash_id });
        const uhd = catalog({ After: hdrFormat.trash_id });
        const after = { ...hdrFormat, trash_scores: { default: 88 } };
        const started = gate();
        const resume = gate();
        const downloads: string[] = [];
        const calls = profileLookups(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) return pairedListing(hd, uhd);
            if (path.endsWith('/film-4k.json')) return uhd(input);
            if (path.endsWith('/cf')) return jsonResponse(files(
                ['before', audioFormat], 'x0', 'x1', 'x2', 'x3', 'x4', 'x5', ['after', after]
            ));
            if (!path.includes('/cf/')) return hd(input);
            downloads.push(path.split('/').at(-1)!);
            if (path.endsWith('/before.json')) {
                started.release();
                await resume.wait;
                return jsonResponse(audioFormat);
            }
            if (path.endsWith('/after.json')) return jsonResponse(after);
            return new Response(null, { status: 503 });
        });
        const pending = calls[action]('hd');
        await started.wait;
        try {
            expect((await calls.detail('film-4k')).items[0]).toMatchObject({ customFormats: [{ score: 88 }] });
        } finally {
            resume.release();
        }
        const result = (await pending).items[0];
        if (action === 'detail') expect(result).toMatchObject({ customFormats: [{ score: 88 }] });
        else expect(result?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 88 }));
        expect(downloads).toEqual(['before.json', 'after.json']);
    });

    it.each(['detail', 'compare'] as const)('counts shared failures when %s joins as downloads fail', async action => {
        const names = Array.from({ length: 12 }, (_, i) => 'x' + i);
        const serve = catalog(Object.fromEntries(names.slice(0, 6).map((name, i) => [name, String(i).repeat(32)])));
        const downloads: string[] = [];
        const pending: ((response: Response) => void)[] = [];
        const ready = gate();
        const joining = gate();
        const calls = profileLookups(input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) return Promise.resolve(jsonResponse(files(...names)));
            if (!path.includes('/cf/')) return serve(input);
            downloads.push(path.split('/').at(-1)!);
            if (downloads.length > 6) return Promise.resolve(new Response(null, { status: 502 }));
            return new Promise(resolve => {
                pending.push(resolve);
                if (pending.length === 6) ready.release();
            });
        }, (_, folder) => {
            if (folder === 'cf' && pending.length === 6) joining.release();
            return new AbortController().signal;
        });
        const first = expect(calls.detail('hd')).rejects.toThrow(/HTTP 503/);
        await ready.wait;
        const second = expect(calls[action]('hd')).rejects.toThrow(/HTTP 503/);
        await joining.wait;
        for (const resolve of pending) resolve(new Response(null, { status: 503 }));
        await Promise.all([first, second]);
        const batch = names.slice(0, 6).map(name => name + '.json');
        expect(downloads).toEqual(batch);
        expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
        // An independent lookup starts over at x0 instead of continuing at x6.
        await expect(calls.detail('hd')).rejects.toThrow(/HTTP 502/);
        expect(downloads.slice(6)).toEqual(batch);
    });

    describe.each(['detail', 'compare'] as const)('%s with conflicting format scores', action => {
        it.each(['failures first', 'duplicate first', 'unique id'])('stops after six failures (%s)', async order => {
            const serve = catalog({ Wanted: 'a'.repeat(32) });
            const hd = catalog();
            const failures = gate();
            const formats = gate();
            let listings = 0;
            const downloads: string[] = [];
            const calls = profileLookups(async input => {
                const path = new URL(String(input)).pathname;
                if (path.endsWith('/cf')) return jsonResponse(++listings === 1 || order === 'unique id'
                    ? files('x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'hdr', ['alias', order === 'unique id' ? audioFormat : hdrFormat])
                    : files('hdr', ['renamed', hdrFormat]));
                if (path.endsWith('/quality-profiles')) return pairedListing(serve, hd);
                if (path.endsWith('/film-4k.json')) return hd(input);
                if (!path.includes('/cf/')) return serve(input);
                const name = path.split('/').at(-1)!;
                downloads.push(name);
                if (name.startsWith('x')) {
                    if (name !== 'x0.json' && name !== 'x1.json') await failures.wait;
                    return new Response(null, { status: name === 'x0.json' ? 503 : 502 });
                }
                await formats.wait;
                const unique = order === 'unique id' && name === 'alias.json';
                return serve(raw + (unique ? '/radarr/cf/audio.json' : '/radarr/cf/hdr.json'));
            });
            const pending = calls[action]('hd');
            await tick(); // Two failures free slots for both candidate files.
            const [first, last] = order === 'duplicate first' ? [formats, failures] : [failures, formats];
            first.release();
            await tick();
            last.release();
            if (order === 'unique id') await expect(pending).resolves.toMatchObject({ items: [{ id: '1'.repeat(32) }] });
            else await expect(pending).rejects.toThrow(/HTTP 503/);
            expect(listings).toBe(order === 'unique id' && action === 'compare' ? 2 : 1);
            expect(downloads).toHaveLength(8);
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
            if (order !== 'unique id') {
                // A later lookup must check the renamed file before trusting HDR.
                await expect(calls.detail('film-4k')).rejects.toThrow(/invalid guide data/i);
                expect(downloads.slice(8)).toEqual(['hdr.json', 'renamed.json']);
            }
        });

        it.each(['renamed', 'renamed with its old name reused', 'deleted'])('rechecks the listing when a disputed file is %s', async change => {
            const hd = catalog();
            let listings = 0;
            const calls = profileLookups(async input => {
                const path = new URL(String(input)).pathname;
                if (path.endsWith('/cf')) {
                    if (++listings === 1) return jsonResponse(files('hdr', ['h-dr', aliasFormat]));
                    if (change === 'renamed with its old name reused') {
                        return jsonResponse(files('hdr', ['h-dr', audioFormat], ['alias', aliasFormat]));
                    }
                    return jsonResponse(change === 'renamed' ? files('hdr', ['alias', aliasFormat]) : files('hdr'));
                }
                if (path.endsWith('/h-dr.json')) return jsonResponse(listings === 1 ? aliasFormat : audioFormat);
                if (path.endsWith('/alias.json')) return jsonResponse(aliasFormat);
                return hd(input);
            });
            const lookup = calls[action]('hd');
            if (change !== 'deleted') await expect(lookup).rejects.toThrow(/invalid guide data/i);
            else if (action === 'detail') expect((await lookup).items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
            else expect((await lookup).items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 20 }));
            expect(listings).toBe(change === 'deleted' && action === 'compare' ? 3 : 2);
            expect(calls.local).toHaveBeenCalledTimes(action === 'compare' ? 1 : 0);
        });

        it.each(['overlap', 'deadline', '503'])('rejects a duplicate seen by an unfinished list (%s)', async mode => {
            const hd = catalog();
            const slow = gate();
            const started = gate();
            const deadline = new AbortController();
            const calls = profileLookups(async input => {
                const path = new URL(String(input)).pathname;
                if (path.endsWith('/cf')) return jsonResponse(files('hdr', ['alias', aliasFormat], 'audio'));
                if (path.endsWith('/alias.json')) {
                    return jsonResponse(aliasFormat);
                }
                if (path.endsWith('/audio.json')) {
                    started.release();
                    await slow.wait;
                    if (mode === '503') return new Response(null, { status: 503 });
                }
                return hd(input);
            }, purpose => purpose === 'list' ? deadline.signal : new AbortController().signal);
            const error = mode === '503' ? /HTTP 503/ : mode === 'deadline' ? /timed out/i : /invalid guide data/i;
            const list = expect(calls.formats()).rejects.toThrow(error);
            await started.wait;
            await tick(); // Both conflicting files have loaded. Audio is still pending.
            const lookup = () => expect(calls[action]('hd')).rejects.toThrow(/invalid guide data/i);
            try {
                if (mode === 'overlap') await lookup();
                if (mode === 'deadline') deadline.abort();
            } finally {
                slow.release();
                await list;
            }
            if (mode !== 'overlap') await lookup();
        });
    });

    it('checks a known duplicate once per lookup and recovers when the ids are unique again', async () => {
        const hd = catalog();
        let listings = 0;
        let aliases = 0;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/cf')) {
                listings++;
                return jsonResponse(files('hdr', ['audio', listings < 3 ? hdrFormat : audioFormat]));
            }
            if (path.endsWith('/audio.json')) {
                aliases++;
                if (listings < 3) return hd(raw + '/radarr/cf/hdr.json');
            }
            return hd(input);
        });
        await expect(guides.formats('radarr')).rejects.toThrow(/invalid guide data/i);
        expect(listings).toBe(1);
        await expect(guides.profile('radarr', 'hd')).rejects.toThrow(/invalid guide data/i);
        expect(listings).toBe(2);
        await expect(guides.profile('radarr', 'hd')).resolves.toMatchObject({ customFormats: [{ score: 20 }] });
        expect(listings).toBe(3);
        expect(aliases).toBe(3);
    });

    it('returns the original score only after a duplicate from a later profile scan clears', async () => {
        let duplicate = true;
        const hd = catalog();
        const uhd = catalog({ DTS: 'b'.repeat(32) });
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(hd, uhd);
            if (url.endsWith('/film-4k.json')) return uhd(input);
            const alias = duplicate ? { trash_id: 'a'.repeat(32), name: 'HDR', trash_scores: { default: 99 } }
                : { trash_id: 'c'.repeat(32), name: 'Other' };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', ['d-ts', alias], ['dts', audioFormat]));
            if (url.endsWith('/d-ts.json')) {
                await tick();
                return jsonResponse(alias);
            }
            if (url.endsWith('/dts.json')) return hd(raw + '/radarr/cf/audio.json');
            return hd(input);
        });
        const { detail, compare, local } = profileLookups(guide);
        const first = await detail('hd');
        expect(first.items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
        await Promise.all([detail('film-4k'), compare('film-4k')].map(result =>
            expect(result).rejects.toThrow(/invalid guide data/i)));
        expect(local).toHaveBeenCalledTimes(1);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/cf?ref=master'))).toHaveLength(2);
        await expect(detail('hd')).rejects.toThrow(/invalid guide data/i);
        duplicate = false;
        expect(await detail('hd')).toEqual(first);
    });

    it.each(['one scan', 'separate scans'])('shares a refresh when revisions give two files the same id in %s', async scan => {
        const original = catalog();
        const fresh = 'c'.repeat(32);
        const next = catalog(scan === 'one scan' ? { HDR: fresh } : { DTS: fresh });
        let changed = false;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            const updated = { trash_id: fresh, name: 'Updated', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(scan === 'one scan'
                            ? files(['hdr', changed ? updated : hdrFormat], ['d-ts', hdrFormat])
                            : files(['hdr', changed ? audioFormat : hdrFormat], ['d-ts', hdrFormat], ['dts', updated]));
            if (!changed) return original(input);
            if (url.endsWith('/d-ts.json')) return original(raw + '/radarr/cf/hdr.json');
            if (url.endsWith('/hdr.json') && scan === 'separate scans') return original(raw + '/radarr/cf/audio.json');
            if (url.endsWith('/hdr.json') || url.endsWith('/dts.json')) {
                return jsonResponse(updated);
            }
            return next(input);
        });
        const { detail, compare, local } = profileLookups(guide);
        await detail('hd');
        changed = true;

        const [result, comparison] = await Promise.all([detail('film-4k'), compare('film-4k')]);
        expect(result.items[0]).toMatchObject({ customFormats: [{ id: fresh, score: 42 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 42 }));
        expect(local).toHaveBeenCalledTimes(1);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/cf?ref=master'))).toHaveLength(3);
        expect(await detail('film-4k')).toEqual(result);
    });

    it.each([
        { cold: false, broken: false }, { cold: false, broken: true }, { cold: true, broken: true }
    ])('refreshes a listed 404 for a moved file (cold: $cold, earlier failure: $broken)', async ({ cold, broken }) => {
        const hd = catalog();
        const uhd = catalog({ Audio: 'b'.repeat(32) });
        let listings = 0;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(hd, uhd);
            if (url.endsWith('/film-4k.json')) return uhd(input);
            const moved = { trash_id: 'b'.repeat(32), name: 'Audio', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) {
                const name = ++listings === 1 ? 'audio' : 'moved';
                return jsonResponse(files('hdr', ...(broken ? ['a-udio'] : []), [name, moved]));
            }
            if (url.endsWith('/a-udio.json')) return new Response(null, { status: 503 });
            if (url.endsWith('/audio.json')) {
                await tick(); // Let the comparison join the same in-flight download.
                return new Response(null, { status: 404 });
            }
            if (url.endsWith('/moved.json')) return jsonResponse(moved);
            return hd(input);
        });
        const { detail, compare, local, list } = profileLookups(guide);
        if (!cold) {
            await list();
            await detail('hd');
        }

        const [result, comparison] = await Promise.all([detail('film-4k'), compare('film-4k')]);
        expect(result.items[0]).toMatchObject({ customFormats: [{ id: 'b'.repeat(32), score: 42 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 42 }));
        expect(local).toHaveBeenCalledTimes(1);
        expect(listings).toBe(3);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/audio.json'))).toHaveLength(1);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/moved.json'))).toHaveLength(1);
    });

    it.each([false, true])('retries a retired reader after another list finds a duplicate (cleared: %s)', async cleared => {
        const extra = { trash_id: 'c'.repeat(32), name: 'Extra' };
        const serve = catalog({ HDR: hdrFormat.trash_id, Extra: extra.trash_id });
        const started = gate();
        const resume = gate();
        let corrected = false;
        let waiting = false;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            const hdr = corrected ? audioFormat : hdrFormat;
            if (path.endsWith('/film-4k.json')) return new Response(null, { status: 503 });
            if (path.endsWith('/cf')) return jsonResponse(files(['hdr', hdr], ['alias', aliasFormat], ['extra', extra]));
            if (path.endsWith('/hdr.json')) return jsonResponse(hdr);
            if (path.endsWith('/alias.json')) return jsonResponse(aliasFormat);
            if (path.endsWith('/extra.json')) {
                if (!corrected && !waiting) {
                    waiting = true;
                    started.release();
                    await resume.wait;
                }
                return jsonResponse(extra);
            }
            return serve(input);
        });
        const pending = guides.profile('radarr', 'hd');
        await started.wait;
        try {
            await tick(); // HDR has arrived, but the lookup still needs Extra.
            await expect(guides.profile('radarr', 'film-4k')).rejects.toThrow(/503/);
            await expect(guides.formats('radarr')).rejects.toThrow(/invalid guide data/i);
            corrected = true;
            if (cleared) await guides.formats('radarr');
        } finally {
            resume.release();
        }
        await expect(pending).resolves.toMatchObject({ customFormats: [{ score: 99 }, { score: null }] });
    });

    it.each([true, false])('revisits a score disputed while another format loads (duplicate persists: %s)', async persists => {
        const hd = catalog();
        const slow = catalog({ HDR: 'a'.repeat(32), Extra: 'c'.repeat(32) });
        const other = catalog({ Audio: 'b'.repeat(32) }, '3'.repeat(32));
        const started = gate();
        const resume = gate();
        let listings = 0;
        const guides = new TrashGuides(async input => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) return profileListing({ hd: hd.hd, 'film-4k': slow.uhd, other: other.hd });
            if (path.endsWith('/film-4k.json')) return slow(input);
            if (path.endsWith('/other.json')) return other(raw + '/radarr/quality-profiles/hd.json');
            const corrected = { trash_id: 'd'.repeat(32), name: 'HDR' };
            const extra = { trash_id: 'c'.repeat(32), name: 'Extra' };
                        if (path.endsWith('/cf')) {
                listings++;
                return jsonResponse(files(
                    ['hdr', listings > 1 && !persists ? corrected : hdrFormat],
                    ['audio', duplicateAudio], ['a-udio', audioFormat], ['extra', extra]
                ));
            }
            if (path.endsWith('/extra.json')) {
                started.release();
                await resume.wait;
                return jsonResponse(extra);
            }
            if (path.endsWith('/audio.json')) {
                return jsonResponse(duplicateAudio);
            }
            if (path.endsWith('/a-udio.json')) return hd(raw + '/radarr/cf/audio.json');
            if (path.endsWith('/hdr.json') && listings > 1 && !persists) {
                return jsonResponse(corrected);
            }
            return hd(input);
        });
        await guides.profile('radarr', 'hd');
        const pending = guides.profile('radarr', 'film-4k');
        await started.wait;
        try {
            const trigger = guides.profile('radarr', 'other');
            if (persists) await expect(trigger).rejects.toThrow(/invalid guide data/i);
            else await trigger;
        } finally {
            resume.release();
        }
        if (persists) await expect(pending).rejects.toThrow(/invalid guide data/i);
        else {
            await expect(pending).resolves.toMatchObject({ customFormats: [{ score: 99 }, { score: null }] });
            expect(listings).toBe(2);
        }
    });

    it('rechecks a disputed format only for profiles that need it', async () => {
        const hd = catalog();
        const uhd = catalog({ Audio: 'b'.repeat(32) });
        let broken = false;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('audio', ['sound', audioFormat], 'hdr'));
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(hd, uhd);
            if (url.endsWith('/film-4k.json')) return uhd(input);
            if (url.endsWith('/sound.json')) {
                return broken ? new Response(null, { status: 503 }) : hd(raw + '/radarr/cf/audio.json');
            }
            return hd(input);
        });
        const guides = new TrashGuides(guide);
        await expect(guides.formats('radarr')).rejects.toThrow(/invalid guide data/i);
        broken = true;
        guide.mockClear();
        await expect(guides.profile('radarr', 'hd')).resolves.toMatchObject({ customFormats: [{ score: 20 }] });
        expect(guide).toHaveBeenCalledTimes(5);
        await expect(guides.profile('radarr', 'film-4k')).rejects.toThrow(/HTTP 503/);
        await expect(guides.formats('radarr')).rejects.toThrow(/HTTP 503/);
    });

    it('still rejects duplicate format ids in a full list after scoring a profile', async () => {
        const serve = catalog();
        const call = client(async input => {
            if (String(input).endsWith('/cf?ref=master')) return jsonResponse(files('hdr', ['audio', hdrFormat]));
            return String(input).endsWith('/audio.json') ? jsonResponse(hdrFormat) : serve(input);
        });
        await call({ app: 'radarr', action: 'profile', profile: 'hd' });
        await expect(call({ app: 'radarr', action: 'formats' })).rejects.toThrow(/invalid guide data/i);
    });

    it('rejects a repeated filename before downloading it twice', async () => {
        const guide = catalog().mockResolvedValueOnce(jsonResponse(files('hdr', 'hdr')));
        await expect(new TrashGuides(guide).formats('radarr')).rejects.toThrow(/invalid guide data/i);
        expect(guide).toHaveBeenCalledTimes(1);
    });

    describe.each(['before', 'after'])('refusal %s finding the required format', timing => {
        it.each([401, 403, 429])('stops the search on HTTP %i', async status => {
            const serve = catalog('b'.repeat(32));
            const call = client(async input => {
                const url = String(input);
                if (url.endsWith('/cf?ref=master')) return jsonResponse(files('audio', 'blocked'));
                if (url.endsWith('/blocked.json')) {
                    if (timing === 'after') await tick();
                    return new Response(null, { status });
                }
                if (timing === 'before' && url.endsWith('/audio.json')) await tick();
                return serve(input);
            });
            await expect(call({ app: 'radarr', action: 'profile', profile: 'hd' })).rejects.toThrow('HTTP ' + status);
        });
    });

    it.each(['list', 'lookup'])('times out only the list when the %s owns the shared download', async owner => {
        const listDeadline = new AbortController();
        const lookupDeadline = new AbortController();
        const slugs = Array.from({ length: 7 }, (_, i) => 'profile-' + i);
        const profiles = numberedProfiles(slugs);
        const batch = gate();
        const last = gate();
        let reads = 0;
        const guides = new TrashGuides(async (input, init) => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/quality-profiles')) return profileListing(profiles);
            if (path.endsWith('/profile-6.json')) {
                reads++;
                await last.wait;
            } else await batch.wait;
            init?.signal?.throwIfAborted();
            return jsonResponse(profiles[path.split('/').at(-1)!.slice(0, -5)]);
        }, Date.now, purpose => purpose === 'list' ? listDeadline.signal : lookupDeadline.signal);
        const list = guides.profiles('radarr').catch((err: unknown) => err);
        await tick();
        if (owner === 'list') {
            batch.release();
            await tick();
            expect(reads).toBe(1);
        }
        const lookup = guides.profile('radarr', 'profile-6');
        await tick();
        if (owner === 'lookup') {
            batch.release();
            await tick();
        }
        expect(reads).toBe(1);
        listDeadline.abort();
        expect(await list).toMatchObject({ kind: 'Timeout' });
        last.release();
        const detail = await lookup;
        expect(await guides.profile('radarr', 'profile-6')).toEqual(detail);
        expect(reads).toBe(1);
    });

    it('does not start downloads after the collection deadline expires', async () => {
        const guide = catalog();
        const call = client(guide, [], Date.now, () => AbortSignal.abort());
        await expect(call({ app: 'radarr', action: 'profile', profile: 'hd' })).rejects.toThrow(/timed out/);
        expect(guide).toHaveBeenCalledTimes(1);
    });

    it('reports a network failure when the required format could not be read', async () => {
        const serve = catalog();
        const call = client(async input => {
            if (String(input).endsWith('/hdr.json')) throw new TypeError('fetch failed');
            return serve(input);
        });
        await expect(call({ app: 'radarr', action: 'profile', profile: 'hd' })).rejects.toThrow(/unreachable.*GitHub\.$/);
    });

    it('shares one format refresh when a newer profile needs a missing format before expiry', async () => {
        let now = 0;
        const guide = catalog().mockResolvedValueOnce(jsonResponse(files('audio')));
        const call = client(guide, [], () => now);
        const app = 'radarr';
        expect((await call({ app, action: 'formats' })).items).toHaveLength(1);

        now += 60_000;
        const input = { app, action: 'profile', profile: 'film-4k' };
        const results = await Promise.all([call(input), call(input), call(input)]);
        for (const result of results) {
            expect(result.items[0]).toMatchObject({ customFormats: [{ id: 'a'.repeat(32), score: 0 }] });
        }
        expect(await call(input)).toEqual(results[0]);
        expect((await call({ app, action: 'formats' })).items).toHaveLength(2);
        // Three initial reads, the selected profile and a shared listing check,
        // then five reads for the fresh pair plus the remaining format and group listing.
        expect(guide).toHaveBeenCalledTimes(13);
    });

    it.each(['profile', 'compare_profile'])('refreshes formats for a previously unread profile on the first %s', async action => {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        const fresh = 'c'.repeat(32);
        const original = catalog();
        const updated = catalog(fresh);
        let now = 0;
        const guide = vi.fn<typeof fetch>(async input => {
            if (!now) return original(input);
            const url = String(input);
            const added = { trash_id: fresh, name: 'HDR', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', 'audio', ['new', added]));
            if (url.endsWith('/new.json')) return jsonResponse(added);
            return updated(input);
        });
        const call = client(guide, [new RadarrAdapter(config, local)], () => now);
        const app = 'radarr';
        await call({ app, action: 'profile', profile: 'hd' });

        now = 60_000;
        const query = { app, action: 'profile', profile: 'film-4k' };
        const result = await call(action === 'profile' ? query : { ...query, action, profile_id: record.id });
        if (action === 'profile') {
            expect(result.items[0]).toMatchObject({ customFormats: [{ id: fresh, score: 42 }] });
        } else {
            expect(result.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 42 }));
            expect(local).toHaveBeenCalledTimes(1);
        }
        guide.mockClear();
        expect((await call(query)).items[0]).toMatchObject({ customFormats: [{ id: fresh, score: 42 }] });
        expect(guide).not.toHaveBeenCalled();
    });

    it('refreshes a cached format listing when a late file read reveals a stale profile', async () => {
        const hd = catalog();
        const original = catalog({ Audio: 'b'.repeat(32) });
        const updated = catalog({ New: 'c'.repeat(32) });
        let changed = false;
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            const film = changed ? updated : original;
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(hd, film);
            if (url.endsWith('/film-4k.json')) return film(input);
            const audio = { trash_id: 'd'.repeat(32), name: 'Audio' };
            const added = { trash_id: 'c'.repeat(32), name: 'New', trash_scores: { default: 30 } };
            if (changed && url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', ['audio', audio], ['new', added]));
            if (url.endsWith('/audio.json')) return jsonResponse(audio);
            if (url.endsWith('/new.json')) return jsonResponse(added);
            return hd(input);
        });
        const { list, detail, compare, local } = profileLookups(guide);
        await list();
        await detail('hd');
        guide.mockClear();
        changed = true;

        const [result, comparison] = await Promise.all([detail('film-4k'), compare('film-4k')]);
        expect(result.items[0]).toMatchObject({ customFormats: [{ score: 30 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 30 }));
        expect(local).toHaveBeenCalledTimes(1);
        expect(await detail('film-4k')).toEqual(result);
        for (const folder of ['quality-profiles', 'cf']) {
            const reads = guide.mock.calls.filter(([url]) => String(url).endsWith('/' + folder + '?ref=master'));
            expect(reads).toHaveLength(folder === 'quality-profiles' ? 3 : 2);
        }
    });

    it('refreshes both directories when format reads straddle the cached profile', async () => {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        const original = catalog();
        const fresh = 'c'.repeat(32);
        let current = 'b'.repeat(32);
        const guide = vi.fn<typeof fetch>(async input => {
            const url = String(input);
            if (url.endsWith('/quality-profiles?ref=master')) return pairedListing(original, catalog(current));
            if (url.endsWith('/film-4k.json')) return catalog(current)(input);
            const audio = { trash_id: current, name: 'HDR', trash_scores: { default: 42 } };
            if (url.endsWith('/cf?ref=master')) return jsonResponse(files('hdr', ['audio', audio]));
            if (url.endsWith('/audio.json')) return jsonResponse(audio);
            return original(input);
        });
        const call = client(guide, [new RadarrAdapter(config, local)], () => 0);
        const app = 'radarr';
        // Cache the format listing and hdr.json, then the second profile. Leave audio.json unread.
        await call({ app, action: 'profile', profile: 'hd' });
        await call({ app, action: 'profiles' });
        current = fresh;
        guide.mockClear();

        const query = { app, profile: 'film-4k' };
        const [detail, comparison] = await Promise.all([
            call({ ...query, action: 'profile' }),
            call({ ...query, action: 'compare_profile', profile_id: record.id })
        ]);
        expect(detail.items[0]).toMatchObject({ customFormats: [{ id: fresh, score: 42 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 42 }));
        expect(local).toHaveBeenCalledTimes(1);
        // The first audio read, then one shared refresh, plus the group listing, its two directory checks and the file.
        expect(guide).toHaveBeenCalledTimes(11);
        expect(await call({ ...query, action: 'profile' })).toEqual(detail);
        expect(guide).toHaveBeenCalledTimes(11);
    });

    it('refreshes an older profile during comparison without repeating the local read', async () => {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        let guide = catalog('c'.repeat(32));
        const call = client(input => guide(input), [new RadarrAdapter(config, local)], () => 0);
        const app = 'radarr';
        await call({ app, action: 'profiles' });

        guide = catalog();
        const result = await call({ app, action: 'compare_profile', profile: 'hd', profile_id: record.id });
        expect(result.items[0]).toMatchObject({ profileId: record.id });
        expect(local).toHaveBeenCalledTimes(1);
        // Check the cached profiles against the new format listing, then retry and check both against groups.
        expect(guide).toHaveBeenCalledTimes(11);
    });

    it('reports a broken profile reference after one shared refresh', async () => {
        const guide = catalog('c'.repeat(32));
        const call = client(guide, [], () => 0);
        const app = 'sonarr';
        await call({ app, action: 'formats' });
        const input = { app, action: 'profile', profile: 'hd' };
        await Promise.all([call(input), call(input)].map(result =>
            expect(result).rejects.toThrow(/upstream error.*profile.*missing custom format/i)));
        // Three format reads, the group listing, two profile reads and a shared format listing check,
        // then one complete retry of both directories, the listing check and three files.
        expect(guide).toHaveBeenCalledTimes(13);
    });

    it.each(['false', '', 'typo'])('blocks only guide calls over HTTP with ARR_MCP_TRASH_GUIDES="%s"', async setting => {
        vi.stubEnv('ARR_MCP_TRASH_GUIDES', setting);
        const guide = catalog();
        const call = client(guide);
        await expect(call({ app: 'radarr', action: 'profiles' })).rejects.toThrow(/TRaSH Guides.*disabled/i);
        expect(guide).not.toHaveBeenCalled();
        expect(await call()).toMatchObject({ items: [], degraded: [] });
    });

    it('refuses comparisons before reading the local instance or GitHub', async () => {
        vi.stubEnv('ARR_MCP_TRASH_GUIDES', 'false');
        const guide = catalog();
        const local = vi.fn<typeof fetch>();
        const call = client(guide, [new RadarrAdapter(config, local)]);
        await expect(call({ app: 'radarr', action: 'compare_naming' })).rejects.toThrow(/TRaSH Guides.*disabled/i);
        expect(local).not.toHaveBeenCalled();
        expect(guide).not.toHaveBeenCalled();
    });

    it('shares a fill across HTTP requests, then refreshes it after an hour', async () => {
        let now = 0;
        const guide = catalog();
        const call = client(guide, [], () => now);
        const query = { app: 'radarr', action: 'profiles', query: 'my personal search' };
        await Promise.all([call(query), call(query), call(query)]);
        expect(guide).toHaveBeenCalledTimes(3);
        now += 3_599_999;
        await call(query);
        expect(guide).toHaveBeenCalledTimes(3);
        now++;
        await call(query);
        expect(guide).toHaveBeenCalledTimes(6);
        for (const [url, init] of guide.mock.calls) {
            expect(String(url)).toMatch(/^https:\/\/(api.github.com\/repos|raw.githubusercontent.com)\/TRaSH-Guides\/Guides\//);
            expect(String(url)).not.toContain('personal');
            expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit', signal: expect.any(AbortSignal) });
            expect(init?.headers).toBeUndefined();
        }
    });

    it.each([404, 503])('refreshes a stale profile despite HTTP %i for an unrelated format', async status => {
        const record = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as { id: number };
        const local = vi.fn<typeof fetch>(async () => jsonResponse(record));
        let serve = catalog('c'.repeat(32));
        const guide = vi.fn<typeof fetch>(async input => {
            if (!String(input).endsWith('/audio.json')) return serve(input);
            serve = catalog();
            return new Response(null, { status });
        });
        const call = client(guide, [new RadarrAdapter(config, local)], () => 0);
        const app = 'radarr';
        await call({ app, action: 'profiles' });
        guide.mockClear();

        const query = { app, profile: 'hd' };
        const [detail, comparison] = await Promise.all([
            call({ ...query, action: 'profile' }),
            call({ ...query, action: 'compare_profile', profile_id: record.id })
        ]);
        expect(detail.items[0]).toMatchObject({ customFormats: [{ score: 20 }] });
        expect(comparison.items[0]?.differences).toContainEqual(expect.objectContaining({ field: 'format', recommended: 20 }));
        expect(local).toHaveBeenCalledTimes(1);
        expect(await call({ ...query, action: 'profile' })).toEqual(detail);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/audio.json'))).toHaveLength(1);
        expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/hd.json'))).toHaveLength(1);
    });

    it('reports a listed format that disappeared as an upstream failure and retries the download', async () => {
        const guide = catalog();
        let missing = true;
        const call = client(async input => {
            if (missing && String(input) === raw + '/radarr/cf/hdr.json') return new Response(null, { status: 404 });
            return guide(input);
        });
        const query = { app: 'radarr', action: 'profile', profile: 'film-4k' };
        await expect(call(query)).rejects.toThrow(/upstream error.*HTTP 404/);
        missing = false;
        expect((await call(query)).items[0]).toMatchObject({ customFormats: [{ score: 0 }] });
    });

    it('can score a profile without an unrelated format but never lists or caches a partial catalog', async () => {
        const guide = catalog();
        let missing = true;
        const call = client(async input => {
            if (missing && String(input) === raw + '/radarr/cf/audio.json') return new Response(null, { status: 404 });
            return guide(input);
        });
        const profile = await call({ app: 'radarr', action: 'profile', profile: 'film-4k' });
        expect(profile.items[0]).toMatchObject({ customFormats: [{ score: 0 }] });
        const list = { app: 'radarr', action: 'formats' };
        await expect(call(list)).rejects.toThrow(/upstream error.*HTTP 404/);
        missing = false;
        expect((await call(list)).items).toHaveLength(2);
    });

    it('reports an unknown profile only after reading the profile catalog', async () => {
        const call = client(catalog());
        await expect(call({ app: 'radarr', action: 'profile', profile: 'missing' }))
            .rejects.toThrow(/not found.*Unknown profile/);
    });

    it.each([
        [404, /upstream error/i], [403, /upstream error/i], [429, /rate limited/i], [503, /upstream error/i]
    ] as const)('reports HTTP %i and retries on the next call', async (status, message) => {
        const guide = catalog().mockResolvedValueOnce(jsonResponse({ message: 'never echo' }, status));
        const call = client(guide);
        const query = { app: 'sonarr', action: 'profiles' };
        await expect(call(query)).rejects.toThrow(message);
        expect((await call(query)).items).toHaveLength(2);
    });

    it.each([
        { 'X-RateLimit-Remaining': '0' },
        { 'Retry-After': '60' }
    ])('recognizes a GitHub rate limit on HTTP 403 with %o', async headers => {
        const call = client(async () => new Response(null, { status: 403, headers }));
        await expect(call({ app: 'sonarr', action: 'profiles' })).rejects.toThrow(/rate limited.*HTTP 403/);
    });

    it('recognizes a secondary limit without headers and keeps the GitHub message private', async () => {
        const call = client(async () => jsonResponse({ message: 'You have exceeded a secondary rate limit. Never echo.' }, 403));
        await expect(call({ app: 'radarr', action: 'profiles' }))
            .rejects.toThrow(/^TRaSH Guides rate limited: GitHub returned HTTP 403\.$/);
    });

    it('rejects unsafe filenames and corrupt files instead of reporting an empty catalog', async () => {
        const guide = catalog().mockResolvedValueOnce(jsonResponse(files('../escape')));
        const call = client(guide);
        const input = { app: 'radarr', action: 'formats' };
        await expect(call(input)).rejects.toThrow(/invalid guide/i);
        expect(guide).toHaveBeenCalledTimes(1);
        // The body matches its Git blob id but is not JSON.
        const bad = { type: 'file', name: 'bad.json', sha: 'd3db885cc0924820c0ac34ca4be032785d10eb69' };
        guide.mockResolvedValueOnce(jsonResponse([bad])).mockResolvedValueOnce(new Response('{bad'));
        await expect(call(input)).rejects.toThrow(/invalid guide/i);
        guide.mockRejectedValueOnce(new Error('private detail'));
        await expect(call(input)).rejects.toThrow(/unreachable.*GitHub\.$/);
        expect((await call(input)).items).toHaveLength(2);
    });

    it('discards incomplete naming data and can retry', async () => {
        const guide = vi.fn<typeof fetch>(async () => jsonResponse({ folder: { default: 'Folder' }, file: { standard: 'Movie' } }))
            .mockResolvedValueOnce(jsonResponse({ folder: {}, file: {} }));
        const call = client(guide);
        const input = { app: 'radarr', action: 'naming' };
        await expect(call(input)).rejects.toThrow(/invalid guide/i);
        expect((await call(input)).items).toHaveLength(1);
    });

    it.each(['detail', 'compare'] as const)('rejects a blank %s key before reading either source', async action => {
        const guide = catalog();
        const calls = profileLookups(guide);
        await expect(calls[action]('   ')).rejects.toThrow(/profile/i);
        expect(calls.local).not.toHaveBeenCalled();
        expect(guide).not.toHaveBeenCalled();
    });

    it('lists valid arguments for the selected action before reading either source', async () => {
        const guide = vi.fn<typeof fetch>();
        const local = vi.fn<typeof fetch>();
        const call = client(guide, [new RadarrAdapter(config, local)]);
        await expect(call({ app: 'radarr', action: 'profiles', category: 'audio' })).rejects.toThrow(
            /profiles.*category.*app, action.*optional.*query, include_hidden, limit, offset/i
        );
        await expect(call({ app: 'radarr', action: 'compare_naming', player: 'plex' })).rejects.toThrow(
            /player.*compare_naming.*app, action.*optional.*media_server/i
        );
        await expect(call({ app: 'radarr', action: 'formats' }, { instance: 'hd' })).rejects.toThrow(
            /instance.*formats.*category, limit, offset/i
        );
        await expect(call({ app: 'radarr', action: 'profile' })).rejects.toThrow(
            /required.*profile: app, action, profile\./i
        );
        for (const selection of [{ profile: 'hd' }, { profile_id: 1 }]) {
            await expect(call({ app: 'radarr', action: 'compare_profile', ...selection })).rejects.toThrow(
                /required.*compare_profile: app, action, profile, profile_id\./i
            );
        }
        expect(guide).not.toHaveBeenCalled();
        expect(local).not.toHaveBeenCalled();
    });

    it('refuses missing instances and misplaced filters before fetching', async () => {
        const guide = catalog();
        const call = client(guide);
        const app = 'radarr';
        await expect(call({ app, action: 'compare_profile', profile_id: 1, profile: 'hd' })).rejects.toThrow(/not configured/);
        await expect(call({ app, action: 'compare_naming' })).rejects.toThrow(/not configured/);
        await expect(call({ app, action: 'profile', profile: 'hd', include_hidden: true })).rejects.toThrow(/include_hidden/);
        await expect(call({ app, action: 'profile', profile: 'hd', limit: 1 })).rejects.toThrow(/limit/);
        await expect(call({ app, action: 'naming', offset: 0 })).rejects.toThrow(/offset/);
        await expect(call({ app, action: 'formats', limit: 0 })).rejects.toThrow(/limit/);
        await expect(call({ app, action: 'profiles', limit: 501 })).rejects.toThrow(/limit/);
        await expect(call({ app, action: 'sizes', offset: -1 })).rejects.toThrow(/offset/);
        await expect(call({ app, action: 'profiles' }, { instance: 'hd' })).rejects.toThrow(/instance/);
        await expect(call({ app, action: 'profiles' }, { service: 'sonarr' })).rejects.toThrow(/agree/);
        expect(guide).not.toHaveBeenCalled();
    });
});

it('pages a shared custom format catalog after filtering and bounds parallel downloads', async () => {
    const names = Array.from({ length: 53 }, (_, index) => String(index));
    let active = 0;
    let peak = 0;
    const guide = vi.fn<typeof fetch>(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/cf-groups')) return jsonResponse(files('hdr-formats-hdr'));
        const bodyFor = (key: string) => ({ trash_id: key.padStart(32, '0'), name: key === '0' ? 'FLAC' : 'HDR ' + key });
        if (path.endsWith('/cf')) return jsonResponse(files(...names.map((key): [string, unknown] => [key, bodyFor(key)])));
        const key = path.split('/').at(-1)!.slice(0, -5);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return jsonResponse(bodyFor(key));
    });
    const call = client(guide);
    const input = { action: 'formats', app: 'radarr', category: 'HDR' };
    const [first, last] = await Promise.all([call(input), call({ ...input, offset: 50 })]);
    expect(first).toMatchObject({ total: 52, offset: 0, returned: 50, truncated: true });
    expect(first.items).toHaveLength(50);
    expect(first.offset! + first.returned!).toBeLessThan(first.total!);
    const middle = await call({ ...input, offset: 25, limit: 25 });
    expect(middle).toMatchObject({ total: 52, offset: 25, returned: 25, truncated: true });
    expect(middle.items).toEqual(first.items.slice(25));
    expect(last).toMatchObject({ total: 52, offset: 50, returned: 2, truncated: true, items: [
        { name: expect.stringContaining('>>HDR 51<</>>') }, { name: expect.stringContaining('>>HDR 52<</>>') }
    ] });
    expect(last.offset! + last.returned!).toBe(last.total);
    expect(await call({ ...input, offset: 52 })).toMatchObject({
        total: 52, offset: 52, returned: 0, truncated: true, items: []
    });
    expect(peak).toBeLessThanOrEqual(6);
    expect(guide).toHaveBeenCalledTimes(55);
});

it('reports missing qualities and formats without leaking raw profile text', async () => {
    const local = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as {
        id: number; items: { quality?: { name: string; id: number }; allowed: boolean }[];
    };
    const single = local.items.find(item => item.quality && item.allowed) ?? local.items.find(item => item.quality)!;
    const guide = catalog(undefined, undefined, { 'audio-formats': audioGroup });
    const call = rpcClient(guide, [new RadarrAdapter(config, async () => jsonResponse({
        ...local, name: 'Local<</>>', upgradeAllowed: false, cutoff: single.quality!.id,
        items: [{ ...single, allowed: true }], formatItems: []
    }))]);
    const input = { app: 'radarr', action: 'compare_profile', profile: 'hd', profile_id: local.id };
    const { structuredContent, text } = await call(input);
    expect(text).toContain('<<untrusted:radarr.profile>>Local\\u003c');
    expect(text).toContain('upgradeAllowed false -> true');
    expect(text).toContain('Add <<untrusted:trash.format>>HDR<</>> (score 20)');
    expect(text).toContain('No published score for <<untrusted:trash.format>>DTS<</>>');
    expect(structuredContent.items[0]).toMatchObject({
        localName: expect.stringContaining('>>Local\\u003c'),
        differences: expect.arrayContaining([
            expect.objectContaining({ field: 'upgradeAllowed', current: false, recommended: true }),
            expect.objectContaining({ field: 'cutoff', recommended: expect.stringContaining('>>WEB 1080p<</>>') }),
            expect.objectContaining({ field: 'quality', current: false, recommended: true }),
            expect.objectContaining({ field: 'quality', current: true, recommended: false }),
            expect.objectContaining({ field: 'format', action: 'add', current: null, recommended: 20 })
        ])
    });
    await expect(call({ ...input, profile_id: local.id + 1 })).rejects.toThrow(/invalid quality profile/i);
});
