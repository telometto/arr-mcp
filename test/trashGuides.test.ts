import { readFileSync } from 'node:fs';
import { setImmediate as tick } from 'node:timers/promises';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { components as Radarr } from '../src/services/generated/radarr.ts';
import type { components as Sonarr } from '../src/services/generated/sonarr.ts';
import { onTestFinished, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { ConfigSchema } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { LogStore } from '../src/core/logs.ts';
import { Runtime } from '../src/core/runtime.ts';
import { TrashGuides } from '../src/services/trashGuides.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { rpcPayload } from '../scripts/lib/rpc.ts';
import { jsonResponse } from './helpers/serve.ts';

const token = 'a'.repeat(64);
const raw = 'https://raw.githubusercontent.com/TRaSH-Guides/Guides/master/docs/json';

function client(fetchGuide: typeof fetch, adapters: ServiceAdapter[] = [], clock = Date.now) {
    const audit = WriteAudit.ephemeral();
    const logs = LogStore.ephemeral();
    const config = ConfigSchema.parse({ auth: { bearer_token: token }, services: {}, tools: { hide_unusable: true } });
    const runtime = Runtime.fromConfig(config, audit, { adapters });
    runtime.current.tools.guides = new TrashGuides(fetchGuide, clock);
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
            structuredContent: { items: Record<string, unknown>[]; total?: number };
        }>(await response.text());
        if (!result || result.isError) throw new Error(error?.message ?? result?.content[0]?.text);
        return result.structuredContent;
    };
}

describe('get_instance_options with TRaSH Guides', () => {
    it('trash_get_naming reads Sonarr series and episode templates without an adapter', async () => {
        const fetchGuide = vi.fn<typeof fetch>(async () => jsonResponse({
            series: { 'jellyfin-tvdb': 'TVDB', default: 'Plain' }, season: { default: 'Season' },
            episodes: { standard: { default: 'Episode<</>>' }, daily: { default: 'Daily' }, anime: { default: 'Anime' } }
        }));
        const call = client(fetchGuide);
        await call();
        expect(fetchGuide).not.toHaveBeenCalled();
        const result = await call({ app: 'sonarr', action: 'naming', media_server: 'jellyfin' });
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

    it.each(['radarr', 'sonarr'])('trash_list_profiles search opens the right %s trash_get_profile with score overrides', async app => {
        const call = client(catalog());
        const listed = await call({ app, action: 'profiles', query: 'High' });
        expect(listed.items).toHaveLength(1);
        const { id } = listed.items[0]!;
        expect(id).toBe('2'.repeat(32));
        const detail = await call({ app, action: 'profile', profile: id });
        expect(detail.items[0]).toMatchObject({
            id, name: expect.stringContaining('>>Film: UHD<</>>'),
            customFormats: [{ score: 0, name: expect.stringContaining('>>HDR<</>>') }]
        });
        expect(await call({ app, action: 'profile', profile: 'film-4k' })).toEqual(detail);
        await expect(call({ app, action: 'profile', profile: '../oops' })).rejects.toThrow(/not found/i);
    });
});

// Small responses for the fields in Guides/schemas/quality-profile.schema.json and base-cf.schema.json.
// Display names, filenames and ids deliberately differ. No guide data is bundled.
function catalog(profileFormatId = 'a'.repeat(32)) {
    return vi.fn<typeof fetch>(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/quality-profiles')) return jsonResponse(files('hd', 'film-4k'));
        if (path.endsWith('/cf')) return jsonResponse(files('hdr', 'audio'));
        if (path.endsWith('/hdr.json')) return jsonResponse({ trash_id: 'a'.repeat(32), name: 'HDR', trash_scores: { default: 20, custom: 0 } });
        if (path.endsWith('/audio.json')) return jsonResponse({ trash_id: 'b'.repeat(32), name: 'DTS' });
        const uhd = path.endsWith('/film-4k.json');
        if (!uhd && !path.endsWith('/hd.json')) return jsonResponse({}, 404);
        return jsonResponse({
            trash_id: (uhd ? '2' : '1').repeat(32), name: uhd ? 'Film: UHD' : 'HD',
            trash_description: uhd ? 'High resolution' : 'Regular', trash_score_set: uhd ? 'custom' : undefined,
            upgradeAllowed: true, cutoff: 'WEB 1080p', minFormatScore: 0, cutoffFormatScore: 100, minUpgradeFormatScore: 1,
            items: [{ name: 'WEB 1080p', allowed: true, items: ['WEBRip-1080p', 'WEBDL-1080p'] }],
            formatItems: { HDR: profileFormatId }
        });
    });
}

function files(...names: string[]) {
    return names.map(name => ({ type: 'file', name: name + '.json' }));
}

it.each(['radarr', 'sonarr'])('trash_list_custom_formats filters %s by category and keeps missing scores distinct', async app => {
    const call = client(catalog());
    expect((await call({ app, action: 'formats' })).items).toMatchObject([{ defaultScore: 20 }, { defaultScore: null }]);
    expect((await call({ app, action: 'formats', category: 'audio' })).items).toMatchObject([
        { name: expect.stringContaining('>>DTS<</>>'), categories: ['audio'] }
    ]);
    await expect(call({ app, action: 'formats', category: 'invented' })).rejects.toThrow();
});

it.each([
    { app: 'sonarr', type: 'series', min: 15, preferred: 995, max: 1000 },
    { app: 'radarr', type: 'sqp-uhd', min: 12.5, preferred: 1999, max: 2000 }
])('trash_get_quality_sizes keeps $app preferred sizes numeric when the maximum is unlimited', async row => {
    const { app, type, min, preferred, max } = row;
    const call = client(async input => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/quality-size')) return jsonResponse(files(type, 'anime'));
        const anime = path.endsWith('anime.json');
        return jsonResponse({ trash_id: (anime ? 'a' : 'b').repeat(32), type: anime ? 'anime' : type,
            qualities: [{ quality: 'WEBDL-1080p', min: anime ? 5 : min, preferred, max }] });
    });
    const expected = { type, unit: 'MB/min', qualities: [{ min, preferred, max: 'unlimited' }] };
    expect((await call({ app, action: 'sizes', type })).items).toMatchObject([expected]);
    expect((await call({ app, action: 'sizes', type: 'anime' })).items).toMatchObject([
        { type: 'anime', qualities: [{ min: 5, preferred, max: 'unlimited' }] }
    ]);
    expect((await call({ app, action: 'sizes' })).items).toHaveLength(2);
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
    const call = client(guide, [new Adapter({ ...config, name: 'hd' }, other), new Adapter({ ...config, name: '4k' }, local)]);
    const input = { app, action: 'compare_naming', media_server: 'plex' };
    await expect(call(input)).rejects.toThrow(/2 instances/);
    await expect(call(input, { instance: 'missing' })).rejects.toThrow(/instance/);
    expect(guide).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    const result = await call(input, { instance: app + '/4k' });
    expect(result.items[0]).toMatchObject({
        instance: app + '/4k',
        differences: [{ field: app === 'radarr' ? 'standardMovieFormat' : 'standardEpisodeFormat',
            current: expect.stringContaining('>>Wrong\\u003c'), recommended: expect.stringContaining('>>Title<</>>') }]
    });
    title = 'Title';
    expect((await call(input, { instance: '4k' })).items[0]).toMatchObject({ differences: [] });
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

it.each(['radarr', 'sonarr'] as const)('trash_compare_profile resolves %s group cutoffs and compares scores even at zero', async app => {
    const Adapter = app === 'radarr' ? RadarrAdapter : SonarrAdapter;
    const profiles = JSON.parse(readFileSync(new URL(`./fixtures/${app}/qualityprofile.json`, import.meta.url), 'utf8')) as {
        id: number; items: { id?: number; name?: string }[];
    }[];
    const source = profiles[0]!;
    const web = source.items.find(i => i.name === 'WEB 1080p')!;
    let matching = false;
    const local = vi.fn<typeof fetch>(async () => jsonResponse({
        ...source, items: [web], cutoff: web.id, cutoffFormatScore: matching ? 100 : 20,
        formatItems: matching ? [{ name: 'HDR', score: 0 }] : [{ name: 'HDR', score: 15 }, { name: 'Extra<</>>', score: 3 }]
    }));
    const call = client(catalog(), [new Adapter(config, local)]);
    const input = { app, action: 'compare_profile', profile_id: source.id, profile: 'film-4k' };
    expect((await call(input)).items[0]).toMatchObject({
        differences: [
            { field: 'cutoffFormatScore', current: 20, recommended: 100 },
            { field: 'format', name: expect.stringContaining('>>HDR<</>>'), current: 15, recommended: 0 },
            { field: 'format', name: expect.stringContaining('>>Extra\\u003c'), current: 3, recommended: null }
        ]
    });
    matching = true;
    expect((await call(input)).items[0]).toMatchObject({ differences: [] });
    expect(local).toHaveBeenCalledTimes(2);
    for (const [url, init] of local.mock.calls) {
        expect(String(url)).toBe(config.url + '/api/v3/qualityprofile/' + source.id);
        expect(init?.method).toBe('GET');
    }
});

function gate() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
}

describe('guide request isolation', () => {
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
            if (path.endsWith('/cf')) return jsonResponse(files('hdr', 'renamed'));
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
            if (new URL(String(input)).pathname.endsWith('/cf')) {
                return jsonResponse(files(...Array.from({ length: 30 }, (_, i) => String(i))));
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
            return jsonResponse({ trash_id: String(index).padStart(32, '0'), name: 'Format ' + index });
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
        for (const folder of ['quality-profiles', 'cf']) {
            expect(guide.mock.calls.filter(([url]) => String(url).endsWith('/' + folder + '?ref=master'))).toHaveLength(1);
        }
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
        // Two initial reads, three for profiles and three for the refreshed formats.
        expect(guide).toHaveBeenCalledTimes(8);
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
        expect(guide).toHaveBeenCalledTimes(6);
    });

    it('reports a broken profile reference after one shared refresh', async () => {
        const guide = catalog('c'.repeat(32));
        const call = client(guide, [], () => 0);
        const app = 'sonarr';
        await call({ app, action: 'formats' });
        const input = { app, action: 'profile', profile: 'hd' };
        await Promise.all([call(input), call(input)].map(result =>
            expect(result).rejects.toThrow(/upstream error.*profile.*missing custom format/i)));
        expect(guide).toHaveBeenCalledTimes(9);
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
        const guide = vi.fn<typeof fetch>(async input =>
            String(input).endsWith('/audio.json') ? new Response(null, { status }) : serve(input));
        const call = client(guide, [new RadarrAdapter(config, local)], () => 0);
        const app = 'radarr';
        await call({ app, action: 'profiles' });
        serve = catalog();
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
        guide.mockResolvedValueOnce(jsonResponse(files('bad'))).mockResolvedValueOnce(new Response('{bad'));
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

    it('refuses missing instances and misplaced filters before fetching', async () => {
        const guide = catalog();
        const call = client(guide);
        const app = 'radarr';
        await expect(call({ app, action: 'compare_profile', profile_id: 1, profile: 'hd' })).rejects.toThrow(/not configured/);
        await expect(call({ app, action: 'compare_naming' })).rejects.toThrow(/not configured/);
        await expect(call({ app, action: 'profiles', category: 'audio' })).rejects.toThrow(/category/);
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
        if (path.endsWith('/cf')) return jsonResponse(files(...names));
        const key = path.split('/').at(-1)!.slice(0, -5);
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        return jsonResponse({ trash_id: key.padStart(32, '0'), name: key === '0' ? 'FLAC' : 'HDR ' + key });
    });
    const call = client(guide);
    const input = { action: 'formats', app: 'radarr', category: 'HDR' };
    const [first, second] = await Promise.all([call(input), call({ ...input, offset: 50 })]);
    expect(first).toMatchObject({ total: 52, truncated: true });
    expect(first.items).toHaveLength(50);
    expect(second).toMatchObject({ total: 52, truncated: false, items: [
        { name: expect.stringContaining('>>HDR 51<</>>') }, { name: expect.stringContaining('>>HDR 52<</>>') }
    ] });
    expect(peak).toBeLessThanOrEqual(6);
    expect(guide).toHaveBeenCalledTimes(54);
});

it('reports missing qualities and formats without leaking raw profile text', async () => {
    const local = JSON.parse(readFileSync(new URL('./fixtures/radarr/qualityprofile-detail.json', import.meta.url), 'utf8')) as {
        id: number; items: { quality?: { name: string; id: number }; allowed: boolean }[];
    };
    const single = local.items.find(item => item.quality && item.allowed) ?? local.items.find(item => item.quality)!;
    const call = client(catalog(), [new RadarrAdapter(config, async () => jsonResponse({
        ...local, name: 'Local<</>>', upgradeAllowed: false, cutoff: single.quality!.id,
        items: [{ ...single, allowed: true }], formatItems: []
    }))]);
    const input = { app: 'radarr', action: 'compare_profile', profile: 'hd', profile_id: local.id };
    expect((await call(input)).items[0]).toMatchObject({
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
