import { compareProfile, type LocalProfile } from './trashProfile.ts';
import type { NamingFormats } from './types.ts';
import * as z from 'zod/v4';
import { TtlCache, type Clock } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { mapLimit } from '../core/gather.ts';
import { fencer } from '../core/fence.ts';

type GuideApp = 'radarr' | 'sonarr';
export const MediaServer = z.enum(['standard', 'plex', 'emby', 'jellyfin']);
const raw = 'https://raw.githubusercontent.com/TRaSH-Guides/Guides/master/docs/json';
const ttl = 60 * 60 * 1000;
const fence = fencer('trash');
const text = z.string().min(1).max(2000);
const options = z.record(z.string(), text);
const movies = z.object({ folder: options, file: options });
const episodes = z.object({ default: text }).catchall(text);
const series = z.object({
    series: options, season: episodes,
    episodes: z.object({ standard: episodes, daily: episodes, anime: episodes })
});

const api = 'https://api.github.com/repos/TRaSH-Guides/Guides/contents/docs/json';
const directory = z.array(z.object({
    type: z.literal('file'),
    name: z.string().regex(/^[a-z0-9_-]{1,120}\.json$/i)
})).min(1).max(500);
const id = z.string().regex(/^[a-f0-9]{32}$/i).toLowerCase();
const profile = z.object({
    trash_id: id, name: text, trash_description: text.optional(), visible: text.optional(),
    trash_score_set: text.optional(), upgradeAllowed: z.boolean(), cutoff: text,
    minFormatScore: z.int(), cutoffFormatScore: z.int(), minUpgradeFormatScore: z.int(),
    language: text.optional(),
    items: z.array(z.object({ name: text, allowed: z.boolean(), items: z.array(text).optional() })).min(1),
    formatItems: z.record(text, id)
});
const format = z.object({
    trash_id: id, name: text, trash_scores: z.record(text, z.int()).optional()
});

const size = z.object({
    trash_id: id,
    type: z.enum(['movie', 'series', 'anime', 'sqp-streaming', 'sqp-uhd']),
    qualities: z.array(z.object({
        quality: text, min: z.number().nonnegative(), preferred: z.number().nonnegative(), max: z.number().nonnegative()
    })).min(1)
});

// Guides publishes names, not categories. One name can match several filters.
const categories = {
    hdr: /hdr|\bdv\b|dolby vision/i,
    audio: /atmos|dts|truehd|audio|surround|sound|stereo|mono|aac|flac|\b(dd|pcm|opus|mp3)\b/i,
    resolution: /(?:480|720|1080|2160)p|4k/i,
    source: /bluray|web|remux|hdtv|dvd|cam|telesync|br-disk/i,
    streaming: /streaming|^(amzn|nf|netflix|dsnp|disney|atvp?|apple|hmax|hbo|max|hulu|pcok|peacock|pmtp|cr|hidive)$/i,
    anime: /anime/i,
    unwanted: /\blq\b|x265.*hdtv|extras|3d|upscale|bad dual|obfuscated/i,
    release: /repack|proper|scene|p2p/i,
    language: /french|german|dutch|multi|language|dual audio|vostfr|^fr |^v[ofq]/i
};

function summary(p: z.infer<typeof profile>) {
    return {
        id: p.trash_id, name: fence(p.name, 'profile'),
        description: fence(p.trash_description?.replaceAll('<br>', '\n') ?? '', 'description')
    };
}

function invalid(): never {
    throw new ServiceError('UpstreamError', 'TRaSH Guides', 'GitHub returned invalid guide data.');
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
    const result = schema.safeParse(data);
    return result.success ? result.data : invalid();
}

async function readJson(response: Response): Promise<unknown> {
    if (!response.body) invalid();
    const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 1024 * 1024) {
            await reader.cancel();
            invalid();
        }
        chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
}

async function rateLimited(response: Response): Promise<boolean> {
    const { status, headers } = response;
    const exhausted = headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after');
    if (status === 403 && !exhausted) {
        // GitHub can report a secondary limit in the message alone. Never echo the body.
        const body = await readJson(response).catch(() => undefined);
        return z.object({ message: z.string().regex(/secondary rate limit/i) }).safeParse(body).success;
    }
    void response.body?.cancel().catch(() => undefined);
    return status === 429 || (status === 403 && exhausted);
}

/** Public requests never go through ServiceHttp, which authenticates to a local instance. */
export class TrashGuides {
    readonly #fetch: typeof fetch;
    readonly #cache: TtlCache;
    readonly #latest = new Map<string, number>();
    #generation = 0;

    constructor(fetchImpl: typeof fetch = fetch, clock: Clock = Date.now) {
        this.#fetch = fetchImpl;
        this.#cache = new TtlCache(clock);
    }

    async #read(url: string, deadline?: AbortSignal, onRefusal?: () => void): Promise<unknown> {
        const timeout = AbortSignal.timeout(10_000);
        const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
        try {
            const response = await this.#fetch(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal });
            if (!response.ok) {
                const { status } = response;
                // Stop scheduling files while we check a possible secondary limit.
                if (status === 401 || status === 403 || status === 429) onRefusal?.();
                const kind = await rateLimited(response) ? 'RateLimited' : 'UpstreamError';
                throw new ServiceError(kind, 'TRaSH Guides', `GitHub returned HTTP ${status}.`, { status });
            }
            return await readJson(response);
        } catch (err) {
            if (err instanceof ServiceError) throw err;
            if (err instanceof SyntaxError) invalid();
            throw new ServiceError(signal.aborted ? 'Timeout' : 'Unreachable', 'TRaSH Guides', 'Could not read GitHub.');
        }
    }

    // Cache only whole validated collections. Caller-supplied names never enter URLs or cache keys.
    #collection<T extends { trash_id: string }>(app: GuideApp, folder: 'quality-profiles' | 'cf' | 'quality-size', schema: z.ZodType<T>) {
        const path = `${app}/${folder}`;
        return this.#cache.get(path, ttl, async () => {
            const generation = ++this.#generation;
            this.#latest.set(path, generation);
            const stop = new AbortController();
            const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(45_000)]);
            try {
                const files = parse(directory, await this.#read(`${api}/${path}?ref=master`, deadline));
                let missing: ServiceError | undefined;
                // A fill can be shared. Bound each of the two possible fills separately.
                let failures = 0;
                let halted = false;
                const halt = () => { halted = true; };
                const results = await mapLimit(files, 6, async ({ name }) => {
                    if (halted) return undefined;
                    try {
                        const data = await this.#read(`${raw}/${path}/${name}`, deadline, halt);
                        return { slug: name.slice(0, -5), data: parse(schema, data) };
                    } catch (err) {
                        // Only a profile with all its scores can use an incomplete format catalog.
                        if (folder !== 'cf' || deadline.aborted || !(err instanceof ServiceError)) throw err;
                        if (err.status !== 404 && (err.status ?? 0) < 500) throw err;
                        missing ??= err;
                        if (++failures >= 3) halt();
                        return undefined;
                    }
                });
                const rows = results.filter(row => row !== undefined);
                if (new Set(rows.map(r => r.data.trash_id)).size !== rows.length) invalid();
                return { rows, path, generation, missing, halted, finished: ++this.#generation };
            } finally {
                stop.abort();
            }
        }, catalog => catalog.missing ? false : ttl);
    }

    async formats(app: GuideApp, category?: string) {
        const filter = category?.toLowerCase();
        if (filter !== undefined && filter !== 'other' && !Object.hasOwn(categories, filter)) {
            throw new Error(`Choose a category from ${Object.keys(categories).join(', ')}, other.`);
        }
        const { rows, missing } = await this.#collection(app, 'cf', format);
        if (missing) throw missing;
        return rows.flatMap(({ data }) => {
            const matches = Object.entries(categories).filter(([, pattern]) => pattern.test(data.name)).map(([key]) => key);
            if (matches.length === 0) matches.push('other');
            if (filter && !matches.includes(filter)) return [];
            return [{
                id: data.trash_id, name: fence(data.name, 'format'),
                categories: matches, defaultScore: data.trash_scores?.default ?? null
            }];
        });
    }

    async sizes(app: GuideApp, type?: string) {
        const { rows } = await this.#collection(app, 'quality-size', size);
        const found = rows.filter(({ data }) => type === undefined || data.type === type.toLowerCase());
        if (!found.length) throw new ServiceError('NotFound', 'TRaSH Guides', 'Unknown size type. Omit type to list them.');
        const unlimitedMax = app === 'sonarr' ? 1000 : 2000;
        return found.map(({ data }) => ({
            type: data.type, unit: 'MB/min',
            qualities: data.qualities.map(q => ({
                quality: fence(q.quality, 'quality'), min: q.min,
                preferred: q.preferred,
                max: q.max === unlimitedMax ? 'unlimited' : q.max
            }))
        }));
    }

    async profiles(app: GuideApp, query = '') {
        const { rows } = await this.#collection(app, 'quality-profiles', profile);
        const search = query.trim().toLowerCase();
        return rows.filter(({ slug, data }) =>
            data.visible !== 'private' && [slug, data.name, data.trash_description, data.trash_id]
                .some(value => value?.toLowerCase().includes(search))
        ).map(({ data }) => summary(data));
    }

    async #profileCatalogs(app: GuideApp, wanted: string) {
        const profiles = await this.#collection(app, 'quality-profiles', profile);
        const p = profiles.rows.find(row => row.data.trash_id === wanted)?.data ??
            profiles.rows.find(row => row.slug === wanted || row.data.name.toLowerCase() === wanted)?.data;
        if (!p) throw new ServiceError('NotFound', 'TRaSH Guides', 'Unknown profile. Use the id from profiles.');
        const formats = await this.#collection(app, 'cf', format);
        const byId = new Map(formats.rows.map(({ data }) => [data.trash_id, data]));
        // Overlapping reads can observe either revision, regardless of which started first.
        const refresh = [];
        if (profiles.generation < formats.finished) refresh.push(profiles);
        if (formats.generation < profiles.finished) refresh.push(formats);
        return { p, byId, refresh, failed: formats.missing, halted: formats.halted };
    }

    async profile(app: GuideApp, key: string, local?: LocalProfile) {
        const wanted = key.trim().toLowerCase();
        let catalogs = await this.#profileCatalogs(app, wanted);
        const firstFailure = catalogs.failed;
        if (!catalogs.halted && Object.values(catalogs.p.formatItems).some(id => !catalogs.byId.has(id))) {
            // A concurrent lookup may already have started replacing either catalog.
            for (const { path, generation } of catalogs.refresh) {
                if (this.#latest.get(path) === generation) this.#cache.invalidate(path);
            }
            catalogs = await this.#profileCatalogs(app, wanted);
        }
        const { p, byId } = catalogs;
        const set = p.trash_score_set ?? 'default';
        const scored = Object.entries(p.formatItems).map(([name, id]) => {
            const cf = byId.get(id);
            if (!cf && catalogs.failed) throw firstFailure ?? catalogs.failed;
            if (!cf) throw new ServiceError('UpstreamError', 'TRaSH Guides', 'The guide profile references a missing custom format.');
            const scores = cf.trash_scores;
            const score = scores && Object.hasOwn(scores, set) ? scores[set] : scores?.default;
            return { id, name, score: score ?? null };
        });
        if (local) return { ...summary(p), ...compareProfile(local, p, scored) };
        return {
            ...summary(p),
            upgradeAllowed: p.upgradeAllowed, cutoff: fence(p.cutoff, 'quality'),
            minFormatScore: p.minFormatScore, cutoffFormatScore: p.cutoffFormatScore,
            minUpgradeFormatScore: p.minUpgradeFormatScore,
            language: p.language && fence(p.language, 'language'),
            scoreSet: fence(set, 'scoreSet'),
            qualities: p.items.map(q => ({
                name: fence(q.name, 'quality'), allowed: q.allowed,
                items: q.items?.map(item => fence(item, 'quality'))
            })),
            customFormats: scored.map(f => ({ ...f, name: fence(f.name, 'format') }))
        };
    }

    async naming(app: GuideApp, server: z.infer<typeof MediaServer>, local?: NamingFormats) {
        const { templates, folder, file } = await this.#templates(app, server);
        const recommended: Record<string, string> = {};
        const differences = [];
        for (const [field, template] of Object.entries(templates)) {
            const value = fence(template, 'naming');
            recommended[field] = value;
            if (local && !local[field]?.matches(template)) {
                differences.push({ field, current: local[field]?.display, recommended: value });
            }
        }
        return {
            media_server: server,
            recommended,
            ...(local ? { differences } : {
                allFolderOptions: Object.keys(folder).map(key => fence(key, 'option')),
                allFileOptions: Object.keys(file).map(key => fence(key, 'option'))
            })
        };
    }

    async #templates(app: GuideApp, server: z.infer<typeof MediaServer>) {
        const url = `${raw}/${app}/naming/${app}-naming.json`;
        const name = (value: string | undefined) => {
            if (value !== undefined) return value;
            this.#cache.invalidate(url);
            return invalid();
        };
        if (app === 'radarr') {
            const { folder, file } = await this.#cache.get(url, ttl, async () => parse(movies, await this.#read(url)));
            const key = server === 'standard' ? 'default' : `${server}-imdb`;
            return {
                folder, file,
                templates: {
                    movieFolderFormat: name(folder[key]),
                    standardMovieFormat: name(file[server === 'standard' ? 'standard' : key])
                }
            };
        }
        const data = await this.#cache.get(url, ttl, async () => parse(series, await this.#read(url)));
        const key = server === 'standard' ? 'default' : server === 'jellyfin' ? 'jellyfin-tvdb' : `${server}-imdb`;
        return {
            folder: data.series, file: data.episodes.standard,
            templates: {
                seriesFolderFormat: name(data.series[key]),
                seasonFolderFormat: name(data.season.default),
                standardEpisodeFormat: name(data.episodes.standard.default),
                dailyEpisodeFormat: name(data.episodes.daily.default),
                animeEpisodeFormat: name(data.episodes.anime.default)
            }
        };
    }
}
