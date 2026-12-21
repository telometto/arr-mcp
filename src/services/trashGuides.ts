import { createHash } from 'node:crypto';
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
const maxFiles = 500;
const directory = z.array(z.object({
    type: z.literal('file'),
    sha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
    name: z.string().regex(/^[a-z0-9_-]{1,120}\.json$/i)
}).transform(({ name, sha }) => ({ name, sha, slug: name.slice(0, -5).toLowerCase() }))).min(1).max(maxFiles)
    .refine(files => new Set(files.map(file => file.name)).size === files.length);
type GuideFile = z.infer<typeof directory>[number];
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
const formatGroup = z.object({
    trash_id: id, custom_formats: z.array(z.object({ trash_id: id })).min(1)
});
const profileGroup = formatGroup.extend({
    name: text, trash_description: text.optional(), default: z.enum(['true', 'false']).optional(),
    quality_profiles: z.object({ include: z.record(text, id) }),
    custom_formats: z.array(z.object({
        trash_id: id, name: text.optional(), required: z.boolean(), default: z.boolean().optional()
    })).min(1)
});

// Cache the richer shape when available. Streaming only needs member ids.
const group = z.union([profileGroup, formatGroup]);

const size = z.object({
    trash_id: id,
    type: z.enum(['movie', 'series', 'anime', 'sqp-streaming', 'sqp-uhd']),
    qualities: z.array(z.object({
        quality: text, min: z.number().nonnegative(), preferred: z.number().nonnegative(), max: z.number().nonnegative()
    })).min(1)
});

// Streaming comes from guide groups. Other filters can match the same name.
const nameCategories = {
    hdr: /hdr|\bdv\b|dolby vision/i,
    audio: /atmos|dts|truehd|audio|surround|sound|stereo|mono|aac|flac|\b(dd|pcm|opus|mp3)\b/i,
    resolution: /(?:480|720|1080|2160)p|4k/i,
    source: /bluray|web|remux|hdtv|dvd|cam|telesync|br-disk/i,
    anime: /anime/i,
    unwanted: /\blq\b|x265.*hdtv|extras|3d|upscale|bad dual|obfuscated/i,
    release: /repack|proper|scene|p2p/i,
    language: /french|german|dutch|multi|language|dual audio|vostfr|^fr |^v[ofq]/i
};
const categories = [...Object.keys(nameCategories), 'streaming', 'other'];

function profileMatch<T>(rows: T[], key: string, label: string, name: (row: T) => string) {
    const wanted = key.toLowerCase();
    const matches = rows.filter(row => name(row).toLowerCase() === wanted);
    if (matches.length < 2) return matches[0];
    const exact = matches.filter(row => name(row) === key);
    if (exact.length !== 1) throw new Error(`Ambiguous profile ${label}. Use the id from profiles.`);
    return exact[0];
}

function profileFilename(files: GuideFile[], key: string) {
    return profileMatch(files, key, 'filename', file => file.name.slice(0, -5));
}

function summary(p: z.infer<typeof profile>) {
    return {
        id: p.trash_id, name: fence(p.name, 'profile'),
        description: fence(p.trash_description?.replaceAll('<br>', '\n') ?? '', 'description')
    };
}

// These default groups depend on HDR equipment or the number of Radarr
// instances. Use the published group ids so a rename cannot change the advice.
const setupGroups = new Set([
    'ef20e67b95a381fb3bc6d1f06ea24f46', // Radarr HDR
    '7e1724c5da59e7474803ad25be98f6a3', // Sonarr HDR
    'feee39414cb4052dbc55d8752f87e211'  // SQP single Radarr
]);

// Base formats take precedence, then required members, then suggestions.
function groupFormats(
    p: z.infer<typeof profile>, groups: { data: z.infer<typeof group> }[], invalidate: () => void
) {
    const included = new Set(Object.values(p.formatItems));
    const required: string[] = [];
    const hints = new Map<string, string>();
    const conditional = new Map<string, { group: string; description: string }>();
    for (const { data } of groups) {
        if (!('quality_profiles' in data)) {
            invalidate();
            invalid();
        }
        if (data.default !== 'true' || !Object.values(data.quality_profiles.include).includes(p.trash_id)) continue;
        const dependsOnSetup = setupGroups.has(data.trash_id);
        for (const member of data.custom_formats) {
            const id = member.trash_id;
            if (included.has(id)) continue;
            if (member.name) hints.set(id, member.name);
            if (member.required && !dependsOnSetup) {
                required.push(id);
                included.add(id);
                conditional.delete(id);
            } else if (member.required || member.default) {
                conditional.set(id, { group: data.name, description: data.trash_description ?? '' });
            }
        }
    }
    return { required, conditional, hints };
}

function invalid(): never {
    throw new ServiceError('UpstreamError', 'TRaSH Guides', 'GitHub returned invalid guide data.');
}

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
    const result = schema.safeParse(data);
    return result.success ? result.data : invalid();
}

type ListedBlob = { sha: string; folder: GuideFolder };

class GuideChanged extends ServiceError {
    constructor(folder: GuideFolder) {
        const file = folder === 'cf-groups' ? 'custom format group' : folder === 'cf' ? 'custom format' : 'profile';
        super('UpstreamError', 'TRaSH Guides', `A ${file} changed since GitHub listed it.`);
    }
}

// Only a blob mismatch warrants retrying a failed read. Use this on the first attempt only.
function retryChanged(err: unknown) {
    if (!(err instanceof GuideChanged)) throw err;
    return undefined;
}

async function readJson(response: Response, expected?: ListedBlob): Promise<unknown> {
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
    const body = Buffer.concat(chunks);
    if (expected) {
        // Git hashes the blob header and the exact file bytes, including whitespace.
        const sha = createHash('sha1').update(`blob ${bytes}\0`).update(body).digest('hex');
        if (sha !== expected.sha) throw new GuideChanged(expected.folder);
    }
    return JSON.parse(body.toString());
}

async function rateLimited(response: Response): Promise<boolean> {
    const { status, headers } = response;
    const exhausted = headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after');
    if (status === 403 && !exhausted) {
        // GitHub can report a secondary limit in the message alone. Never echo the body.
        const body = await readJson(response).catch(() => undefined);
        return z.object({ message: z.string().regex(/secondary rate limit/i) }).safeParse(body).success;
    }
    // A broken response stream must not hide a refusal or rate limit.
    void response.body?.cancel().catch(() => undefined);
    return status === 429 || (status === 403 && exhausted);
}

const parallel = 6;
const maxFormatFailures = 6;
type GuideFolder = 'quality-profiles' | 'cf' | 'quality-size' | 'cf-groups';
type Listing = { path: string; peer?: Listing; groups?: Listing; owner?: Listing; retiredAt?: number };
type DirectoryCheck = { loaded: number; checkAfter: (revision: number) => Promise<void> | undefined };

async function checkListings(...directories: DirectoryCheck[]) {
    for (const directory of directories) {
        const others = directories.filter(other => other !== directory);
        await directory.checkAfter(Math.max(...others.map(other => other.loaded)));
    }
}

export type ScanDeadline = (purpose: 'list' | 'lookup', folder: GuideFolder) => AbortSignal;

function timedOut() {
    return new ServiceError('Timeout', 'TRaSH Guides', 'Could not read GitHub.');
}

// Share slots across reads and listing refreshes. Only cache misses need a slot.
class Downloads {
    #available = parallel;
    readonly #waiting = new Set<() => void>();

    async run<T>(signal: AbortSignal, load: () => Promise<T>): Promise<T> {
        if (this.#available > 0) this.#available--;
        else await new Promise<void>((resolve, reject) => {
            const start = () => {
                this.#waiting.delete(start);
                signal.removeEventListener('abort', expire);
                resolve();
            };
            const expire = () => {
                this.#waiting.delete(start);
                reject(timedOut());
            };
            this.#waiting.add(start);
            signal.addEventListener('abort', expire, { once: true });
        });
        try {
            if (signal.aborted) throw timedOut();
            return await load();
        } finally {
            const next = this.#waiting.values().next().value;
            if (next) next();
            else this.#available++;
        }
    }
}

type HaltReason = 'complete' | 'failure limit' | 'refusal';

type Scan = {
    signal: AbortSignal;
    queued: Set<() => void>;
    halt: (reason: HaltReason) => void;
    found: (id: string) => void;
    fail: (err: unknown, refused: boolean) => void;
};

// A listing owns the cache. A download belongs to all scans waiting for that file.
function fileCache<T extends { trash_id: string }>(
    downloads: Downloads, fetchFile: (file: GuideFile, signal: AbortSignal, onRefusal: () => void) => Promise<T>
) {
    const cache = new Map<string, ReturnType<typeof start>>();

    function start(file: GuideFile) {
        const { name } = file;
        const controller = new AbortController();
        const readers = new Set<Scan>();
        const state: {
            started: boolean; refused: boolean; result?: T; failure?: { error: unknown };
        } = { started: false, refused: false };
        const value = downloads.run(controller.signal, async () => {
            state.started = true;
            try {
                const result = await fetchFile(file, controller.signal, () => {
                    state.refused = true;
                    for (const reader of readers) reader.halt('refusal');
                });
                state.result = result;
                // Withdraw queued work before this slot passes to the next download.
                for (const reader of readers) reader.found(result.trash_id);
                return result;
            } catch (err) {
                // Stop every affected scan before handing the slot to the next file.
                state.failure = { error: err };
                for (const reader of readers) reader.fail(err, state.refused);
                throw err;
            }
        });
        const entry = { value, readers, controller, state };
        cache.set(name, entry);
        void value.catch(err => {
            // Readers still using a stale listing must join its refresh, even after this rejection.
            if (!(err instanceof GuideChanged) && cache.get(name) === entry) cache.delete(name);
        });
        return entry;
    }

    return async (file: GuideFile, scan: Scan): Promise<T | undefined> => {
        const { signal } = scan;
        signal.throwIfAborted();
        const { name } = file;
        const entry = cache.get(name) ?? start(file);
        const { result, failure } = entry.state;
        // A reader can join after notification but before the rejected promise is evicted.
        if (failure) {
            scan.fail(failure.error, entry.state.refused);
            throw failure.error;
        }
        if (result) {
            scan.found(result.trash_id);
            return result;
        }
        entry.readers.add(scan);
        if (entry.state.refused) scan.halt('refusal');
        return new Promise<T | undefined>((resolve, reject) => {
            const cleanup = () => {
                signal.removeEventListener('abort', cancel);
                scan.queued.delete(withdraw);
                entry.readers.delete(scan);
            };
            const detach = () => {
                cleanup();
                if (!entry.readers.size && !entry.state.failure && cache.get(name) === entry) {
                    cache.delete(name);
                    entry.controller.abort();
                }
            };
            const cancel = () => {
                detach();
                reject(signal.reason instanceof Error ? signal.reason : timedOut());
            };
            const withdraw = () => {
                if (entry.state.started) return;
                detach();
                resolve(undefined);
            };
            if (!entry.state.started) scan.queued.add(withdraw);
            signal.addEventListener('abort', cancel, { once: true });
            void entry.value.then(resolve, reject).finally(cleanup);
        });
    };
}

function isRefusal(status: number | undefined) {
    return status === 401 || status === 403 || status === 429;
}

function fileFailure(err: unknown): err is ServiceError {
    if (!(err instanceof ServiceError) || err instanceof GuideChanged) return false;
    if (err.kind === 'UpstreamError') return !isRefusal(err.status);
    return err.kind === 'Unreachable' || err.kind === 'Timeout';
}

// Share the failure count with the one retry, never with a different lookup.
class FormatFailures {
    #count = 0;
    first?: ServiceError;

    get #exhausted() {
        return this.#count >= maxFormatFailures;
    }

    record(err: ServiceError) {
        this.first ??= err;
        this.#count++;
        return this.#exhausted;
    }

    throwIfExhausted() {
        if (this.#exhausted && this.first) throw this.first;
    }
}

type FormatSearch = { ids: string[]; failures: FormatFailures };

// For a profile, try likely filenames first. Only search the remaining files if an id is
// still missing. Lists always require every file and preserve directory order.
async function readFiles<T extends { trash_id: string }>(
    files: GuideFile[], selected: GuideFile[], resolved: ReadonlyMap<string, GuideFile>,
    load: (file: GuideFile, scan: Scan) => Promise<T | undefined>, deadline: AbortSignal, search?: FormatSearch
) {
    const required = search && new Set(search.ids);
    let halted: HaltReason | undefined;
    let failed: ServiceError | undefined;
    const stop = new AbortController();
    // Only a complete set of ids can make a file failure irrelevant.
    const canSkip = (err: unknown): err is ServiceError => required !== undefined && !deadline.aborted && fileFailure(err);
    const reader: Scan = {
        signal: AbortSignal.any([stop.signal, deadline]),
        queued: new Set(),
        halt(reason) {
            if (halted === 'refusal') return;
            halted = reason;
            for (const withdraw of this.queued) withdraw();
        },
        found(id) {
            if (required?.delete(id) && !required.size) this.halt('complete');
        },
        fail(err, refused) {
            // Keep the refusal alive until its body tells us whether GitHub rate limited us.
            if (halted === 'refusal' && !refused) return;
            if (!canSkip(err)) stop.abort(err);
            // Active files can still reveal a duplicate after the last id arrives.
            else if (search?.failures.record(err)) this.halt('failure limit');
        }
    };
    const scan = (batch: GuideFile[]) => mapLimit(batch, parallel, async file => {
        if (halted || stop.signal.aborted || required?.size === 0) return;
        try {
            const row = await load(file, reader);
            if (row) return { file, data: row };
        } catch (err) {
            // A sibling can fail while the refusal is still being classified.
            reader.signal.throwIfAborted();
            if (halted === 'refusal') return;
            if (!canSkip(err)) throw err;
            failed ??= err;
        }
    });
    const results = await scan(selected);
    if (!halted && required?.size) {
        // Another reader may have resolved a renamed file while our guesses were loading.
        // Read those cache hits through the same duplicate checks before starting any downloads.
        const known = new Set([...required].map(id => resolved.get(id)));
        const remaining = files.filter(file => !selected.includes(file));
        const hits = remaining.filter(file => known.has(file));
        if (hits.length) results.push(...await scan(hits));
        if (!halted && required.size) results.push(...await scan(remaining.filter(file => !known.has(file))));
    }
    if (required?.size) search?.failures.throwIfExhausted();
    const rows = results.filter(row => row !== undefined);
    return { rows, failed: required?.size ? failed : undefined };
}

type Evidence = { names: Set<string>; blobs: Set<string> };
type Settlement = { version: number; token: symbol };

function disputedFiles(files: GuideFile[], { names, blobs }: Evidence) {
    // A missing name requires a full scan. If a name was reused, also check
    // every file carrying the original contents under a new name.
    const listed = new Set(files.map(file => file.name));
    if ([...names].some(name => !listed.has(name))) return files;
    return files.filter(file => names.has(file.name) || (file.sha && blobs.has(file.sha)));
}

// Disputes outlive a failed listing. Only a successful read of the implicated
// files in the current listing can clear them.
class Disputes {
    readonly #pending = new Map<string, Evidence & { token: symbol }>();
    #full: symbol | undefined;
    // A retired reader may still hold a score when a newer listing settles its dispute.
    // Remember only the last settlement per id, never the old listings or their files.
    readonly #settled = new Map<string, Settlement>();
    #settledFull?: Settlement;
    #evictedThrough = 0;
    #version = 0;

    get version() {
        return this.#version;
    }

    settledSince(id: string, version: number, checked: WeakSet<symbol>) {
        // Two listings can independently validate the same evidence. Only a
        // settlement the retired reader missed should invalidate its result.
        const missed = (settled: Settlement | undefined) =>
            settled !== undefined && settled.version > version && !checked.has(settled.token);
        return this.#evictedThrough > version || missed(this.#settledFull) || missed(this.#settled.get(id));
    }

    has(id: string, checked?: WeakSet<symbol>) {
        const dispute = this.#full ?? this.#pending.get(id)?.token;
        return dispute !== undefined && !checked?.has(dispute);
    }

    // A slower, expired listing can report a conflict after the current reader
    // checked both files. Keep the evidence for readers that haven't done so.
    unresolved(id: string, resolved: Map<string, GuideFile>, files: GuideFile[]) {
        if (resolved.size === files.length) return false;
        if (this.#full) return true;
        const evidence = this.#pending.get(id);
        if (!evidence) return false;
        const checked = new Set(resolved.values());
        return disputedFiles(files, evidence).some(file => !checked.has(file));
    }

    remember(id: string, first: GuideFile, second: GuideFile) {
        const previous = this.#pending.get(id);
        const names = new Set(previous?.names);
        const blobs = new Set(previous?.blobs);
        for (const file of [first, second]) {
            names.add(file.name);
            if (file.sha) blobs.add(file.sha);
        }
        this.#pending.set(id, { names, blobs, token: Symbol() });
        // Bound history across revisions, even if filenames, contents or ids keep changing.
        let count = 0;
        for (const files of this.#pending.values()) count += Math.max(files.names.size, files.blobs.size);
        if (this.#full || count > maxFiles) {
            this.#pending.clear();
            this.#full = Symbol();
        }
    }

    async validate<T>(
        files: GuideFile[], current: () => boolean, checked: WeakSet<symbol>,
        read: (files: GuideFile[]) => Promise<T>, ids?: string[]
    ) {
        const full = this.#full;
        const required = ids && !full ? new Set(ids) : undefined;
        const pending = new Map([...this.#pending].filter(([id]) => !required || required.has(id)));
        if (required) {
            const names = new Set<string>();
            const blobs = new Set<string>();
            for (const disputed of pending.values()) {
                for (const name of disputed.names) names.add(name);
                for (const sha of disputed.blobs) blobs.add(sha);
            }
            files = disputedFiles(files, { names, blobs });
        }
        const result = await read(files);
        // A concurrent failure may have retired this listing during the read.
        // Its readers checked these versions, but cannot clear them for other listings.
        if (full) checked.add(full);
        for (const evidence of pending.values()) checked.add(evidence.token);
        if (current()) {
            // A concurrent scan can add another file to an existing dispute.
            if (full && this.#full === full) {
                this.#full = undefined;
                this.#settled.clear();
                this.#settledFull = { version: ++this.#version, token: full };
            }
            for (const [id, evidence] of pending) {
                if (this.#pending.get(id) !== evidence) continue;
                this.#pending.delete(id);
                this.#settled.set(id, { version: ++this.#version, token: evidence.token });
            }
            if (this.#settled.size > maxFiles) {
                // Older readers must revalidate if we can no longer distinguish affected ids.
                this.#settled.clear();
                this.#evictedThrough = ++this.#version;
            }
        }
        return result;
    }
}

/** Public requests never go through ServiceHttp, which authenticates to a local instance. */
export class TrashGuides {
    readonly #fetch: typeof fetch;
    readonly #cache: TtlCache;
    readonly #scanDeadline: ScanDeadline;
    readonly #downloads = new Map<string, Downloads>();
    // Order directory responses independently of the TTL clock, even in the same millisecond.
    #revision = 0;
    readonly #latest = new Map<string, Listing>();
    readonly #disputes = new Map<string, Disputes>();

    constructor(
        fetchImpl: typeof fetch = fetch, clock: Clock = Date.now,
        scanDeadline: ScanDeadline = () => AbortSignal.timeout(45_000)
    ) {
        this.#scanDeadline = scanDeadline;
        this.#fetch = fetchImpl;
        this.#cache = new TtlCache(clock);
    }

    async #read(url: string, deadline?: AbortSignal, onRefusal?: () => void, expected?: ListedBlob): Promise<unknown> {
        const timeout = AbortSignal.timeout(10_000);
        const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
        try {
            const response = await this.#fetch(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal });
            if (!response.ok) {
                const { status } = response;
                // Stop scheduling files while we check a possible secondary limit.
                if (isRefusal(status)) onRefusal?.();
                const kind = await rateLimited(response) ? 'RateLimited' : 'UpstreamError';
                throw new ServiceError(kind, 'TRaSH Guides', `GitHub returned HTTP ${status}.`, { status });
            }
            return await readJson(response, expected);
        } catch (err) {
            if (err instanceof ServiceError) throw err;
            if (err instanceof SyntaxError) invalid();
            if (signal.aborted) throw timedOut();
            throw new ServiceError('Unreachable', 'TRaSH Guides', 'Could not read GitHub.');
        }
    }

    // A profile and its formats can switch score sets without changing any ids.
    // Always retire the pair, even if only one file failed.
    #retire(listing: Listing) {
        if (this.#latest.get(listing.path) !== listing) return;
        listing.retiredAt = this.#disputes.get(listing.path)?.version ?? 0;
        this.#latest.delete(listing.path);
        this.#cache.invalidate(listing.path);
        if (listing.peer) this.#retire(listing.peer);
        if (listing.groups) this.#retire(listing.groups);
    }

    #startListing(app: GuideApp, folder: GuideFolder, path: string) {
        const expired = this.#latest.get(path);
        if (expired) this.#retire(expired);
        const listing: Listing = { path };
        this.#latest.set(path, listing);
        if (folder === 'cf-groups') {
            const owner = this.#latest.get(`${app}/cf`) ?? this.#latest.get(`${app}/quality-profiles`);
            if (owner) {
                owner.groups = listing;
                listing.owner = owner;
            }
        } else if (folder !== 'quality-size') {
            const other = folder === 'cf' ? 'quality-profiles' : 'cf';
            const peer = this.#latest.get(`${app}/${other}`);
            if (peer) {
                listing.peer = peer;
                peer.peer = listing;
            }
        }
        return listing;
    }

    async #directory(path: string, folder: GuideFolder) {
        const files = parse(directory, await this.#read(`${api}/${path}?ref=master`));
        if (folder !== 'quality-size' && files.some(file => !file.sha)) invalid();
        return files;
    }

    // Each validated directory owns its file cache. Expiring or refreshing the listing drops both.
    #collection<T extends { trash_id: string }>(app: GuideApp, folder: GuideFolder, schema: z.ZodType<T>) {
        const path = `${app}/${folder}`;
        return this.#cache.get(path, ttl, async () => {
            const listing = this.#startListing(app, folder, path);
            let checkedThrough = this.#revision;
            let files: GuideFile[];
            try {
                files = await this.#directory(path, folder);
            } catch (err) {
                // TtlCache drops the rejected promise. Drop its ownership too.
                this.#retire(listing);
                throw err;
            }
            const loaded = ++this.#revision;
            const downloads = this.#downloads.get(path) ?? new Downloads();
            this.#downloads.set(path, downloads);
            const current = () => this.#latest.get(path) === listing;
            const invalidate = (err?: unknown) => {
                // A changed group also invalidates the profile and scores it was paired with.
                if (err instanceof GuideChanged && listing.owner && current()) this.#retire(listing.owner);
                this.#retire(listing);
            };
            const disputes = this.#disputes.get(path) ?? new Disputes();
            this.#disputes.set(path, disputes);
            // Keep this evidence even if another reader replaces the listing
            // and settles the dispute before a slow scan finishes.
            const checked = new WeakSet<symbol>();
            const disputed = new Set<string>();
            const resolved = new Map<string, GuideFile>();
            const load = fileCache(downloads, async (file, signal, onRefusal) => {
                const { name, sha } = file;
                const expected = folder !== 'quality-size' && sha ? { sha, folder } : undefined;
                const data = parse(schema, await this.#read(`${raw}/${path}/${name}`, signal, onRefusal, expected));
                signal.throwIfAborted();
                // Record the id before anyone can reuse this file. Another file in
                // the same scan may still be loading, fail or hit the deadline.
                const previous = resolved.get(data.trash_id);
                if (previous && previous !== file) {
                    disputed.add(data.trash_id);
                    disputes.remember(data.trash_id, previous, file);
                } else {
                    resolved.set(data.trash_id, file);
                }
                return data;
            });
            const read = async (selected: GuideFile[], deadline: AbortSignal, search?: FormatSearch) => {
                try {
                    const result = await readFiles(files, selected, resolved, load, deadline, search);
                    const conflict = new Set<string>();
                    for (const { data } of result.rows) {
                        if (disputed.has(data.trash_id)) conflict.add(data.trash_id);
                    }
                    if (conflict.size && !search) invalid();
                    return { ...result, conflict: conflict.size ? conflict : undefined };
                } catch (err) {
                    // A deadline alone says nothing about the shared listing.
                    if (!deadline.aborted || disputed.size) invalidate(err);
                    if (deadline.aborted) throw timedOut();
                    throw err;
                }
            };
            const validate = (deadline: AbortSignal, ids?: string[]) =>
                disputes.validate(files, current, checked, selected => read(selected, deadline), ids);
            const list = (deadline = this.#scanDeadline('list', folder)) => validate(deadline);
            const recheck = async (ids: string[], deadline: AbortSignal) => {
                if (ids.some(id => disputes.has(id))) await validate(deadline, ids);
            };
            const isDisputed = (id: string) => {
                if (disputed.has(id)) return true;
                if (listing.retiredAt === undefined) return disputes.unresolved(id, resolved, files);
                return disputes.has(id, checked) || disputes.settledSince(id, listing.retiredAt, checked);
            };
            const revalidate = async () => {
                try {
                    const fresh = await this.#directory(path, folder);
                    const blobs = new Map(fresh.map(file => [file.name, file.sha]));
                    if (files.length !== fresh.length || files.some(file => blobs.get(file.name) !== file.sha)) {
                        throw new GuideChanged(folder);
                    }
                } catch (err) {
                    invalidate(err);
                    throw err;
                }
            };
            // Check a directory once against every newer or overlapping listing.
            // Concurrent readers share the check, including its failure.
            let check: Promise<void> | undefined;
            const checkAfter = (revision: number) => {
                if (checkedThrough < revision) {
                    checkedThrough = this.#revision;
                    check = revalidate();
                }
                return check;
            };
            return { files, read, list, recheck, invalidate, listing, resolved, isDisputed, loaded, checkAfter };
        });
    }

    #groups(app: GuideApp, owner: Listing) {
        // A concurrent refresh may have replaced the catalog while we read it.
        if (this.#latest.get(owner.path) !== owner) throw new GuideChanged('cf-groups');
        return this.#collection(app, 'cf-groups', group);
    }

    async formats(app: GuideApp, category?: string) {
        const filter = category?.toLowerCase();
        if (filter !== undefined && !categories.includes(filter)) {
            throw new Error(`Choose a category from ${categories.join(', ')}.`);
        }
        const list = async (retry: boolean) => {
            const formats = await this.#collection(app, 'cf', format);
            const { rows } = await formats.list();
            const groups = await this.#groups(app, formats.listing);
            const selected = groups.files.filter(file => file.name.startsWith('streaming-services-'));
            const members = await groups.read(selected, this.#scanDeadline('list', 'cf-groups'));
            const streaming = new Set(members.rows.flatMap(({ data }) => data.custom_formats.map(cf => cf.trash_id)));
            // A new group can reference a format published after the cached listing.
            // Retry once before claiming the filtered page is complete.
            if ([...streaming].some(id => !formats.resolved.has(id))) {
                formats.invalidate();
                if (retry) throw new ServiceError('UpstreamError', 'TRaSH Guides', 'A streaming group references a missing custom format.');
                throw new GuideChanged('cf');
            }
            return { rows, streaming };
        };
        const { rows, streaming } = await list(false).catch(retryChanged) ?? await list(true);
        return rows.flatMap(({ data }) => {
            const matches = Object.entries(nameCategories).filter(([, pattern]) => pattern.test(data.name)).map(([key]) => key);
            if (streaming.has(data.trash_id)) matches.push('streaming');
            if (matches.length === 0) matches.push('other');
            if (filter && !matches.includes(filter)) return [];
            return [{
                id: data.trash_id, name: fence(data.name, 'format'),
                categories: matches, defaultScore: data.trash_scores?.default ?? null
            }];
        });
    }

    async sizes(app: GuideApp, type?: string) {
        const catalog = await this.#collection(app, 'quality-size', size);
        const { rows } = await catalog.list();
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

    async profiles(app: GuideApp, query = '', includeHidden = false) {
        const list = async () => (await this.#collection(app, 'quality-profiles', profile)).list();
        const { rows } = await list().catch(retryChanged) ?? await list();
        const search = query.trim().toLowerCase();
        return rows.filter(({ file, data }) =>
            (includeHidden || data.visible !== 'private') && [file.slug, data.name, data.trash_description, data.trash_id]
                .some(value => value?.toLowerCase().includes(search))
        ).map(({ data }) => summary(data));
    }

    async #profileCatalogs(app: GuideApp, key: string, failures: FormatFailures, compare: boolean, retryIds?: Set<string>) {
        const profiles = await this.#collection(app, 'quality-profiles', profile);
        // An id takes precedence even if a filename happens to look like one.
        const wanted = key.toLowerCase();
        const possibleId = id.safeParse(wanted).success;
        const file = possibleId ? undefined : profileFilename(profiles.files, key);
        const profileDeadline = this.#scanDeadline('lookup', 'quality-profiles');
        const { rows } = file ? await profiles.read([file], profileDeadline) : await profiles.list(profileDeadline);
        const idMatch = rows.find(row => row.data.trash_id === wanted);
        // Delay filename disambiguation until a possible id has been ruled out.
        const filename = possibleId && !idMatch ? profileFilename(profiles.files, key) : file;
        const selected = idMatch ?? (filename
            ? rows.find(row => row.file === filename)
            : profileMatch(rows, key, 'name', row => row.data.name));
        if (!selected) throw new ServiceError('NotFound', 'TRaSH Guides', 'Unknown profile. Use the id from profiles.');
        const p = selected.data;
        const ids = Object.values(p.formatItems);
        const byId = new Map<string, z.infer<typeof format>>();
        // A comparison can have group scores even if the base profile is empty.
        const earlyGroups = compare && !ids.length ? await this.#groups(app, profiles.listing) : undefined;
        const loadGroups = async (groups: NonNullable<typeof earlyGroups>) => {
            const { rows } = await groups.list(this.#scanDeadline('lookup', 'cf-groups'));
            return groupFormats(p, rows, groups.invalidate);
        };
        let extra = earlyGroups && await loadGroups(earlyGroups);
        const needsFormats = ids.length || extra?.required.length || extra?.conditional.size;
        if (earlyGroups && !needsFormats) await checkListings(profiles, earlyGroups);
        if (file) await profiles.recheck([p.trash_id], profileDeadline);
        if (!needsFormats) {
            return { p, byId, profiles, ids, extra, formats: undefined, conflict: undefined, failed: undefined };
        }

        // Filenames are hints only. Resolve by id even when a guide renames a file.
        const formats = await this.#collection(app, 'cf', format);
        // A list refresh can overtake this lookup while it reads the profile.
        if (profiles.listing.peer !== formats.listing) throw new GuideChanged('quality-profiles');
        if (earlyGroups) await checkListings(profiles, formats, earlyGroups);
        else await checkListings(profiles, formats);
        const deadline = this.#scanDeadline('lookup', 'cf');
        const normalize = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
        const scan = async (targets: string[], labels: [string | undefined, string][]) => {
            await formats.recheck(targets, deadline);
            const known = new Set<GuideFile>();
            const names = new Set<string>();
            for (const [name, id] of labels) {
                const resolved = formats.resolved.get(id);
                if (resolved) known.add(resolved);
                else if (name) names.add(normalize(name));
            }
            const matches = formats.files.filter(f => known.has(f) || names.has(normalize(f.slug)));
            const result = await formats.read(matches, deadline, { ids: targets, failures });
            for (const { data } of result.rows) byId.set(data.trash_id, data);
            return { conflict: result.conflict, failed: result.failed };
        };
        if (retryIds) await formats.recheck([...retryIds], deadline);
        if (ids.length) {
            const base = await scan(ids, Object.entries(p.formatItems));
            if (!compare || base.conflict || ids.some(id => !byId.has(id))) {
                return { p, byId, profiles, ids, extra, formats, ...base };
            }
        }
        // Finish the base lookup first so detail and comparison share failures
        // and duplicate checks. Group members use the same deadline and budget.
        if (!extra) {
            const groups = await this.#groups(app, profiles.listing);
            await checkListings(profiles, formats, groups);
            extra = await loadGroups(groups);
        }
        const additions = [...extra.required, ...extra.conditional.keys()];
        if (!additions.length) return { p, byId, profiles, ids, extra, formats, conflict: undefined, failed: undefined };
        failures.throwIfExhausted();
        ids.push(...additions);
        const result = await scan(additions, additions.map(id => [extra.hints.get(id), id]));
        return { p, byId, profiles, ids, extra, formats, ...result };
    }

    async profile(app: GuideApp, key: string, local?: LocalProfile) {
        const wanted = key.trim();
        const failures = new FormatFailures();
        const first = await this.#profileCatalogs(app, wanted, failures, !!local).catch(retryChanged);
        // Check the listing used by this reader after the last await, before
        // returning any scores. Another scan can find a duplicate while we wait.
        const conflictingFormats = (catalogs: NonNullable<typeof first>) => {
            const { p, profiles, formats, conflict } = catalogs;
            if (profiles.isDisputed(p.trash_id)) invalid();
            if (formats && (conflict || catalogs.ids.some(formats.isDisputed))) return formats;
        };
        const conflict = first && conflictingFormats(first);
        let catalogs;
        if (!first || conflict || first.ids.some(id => !first.byId.has(id))) {
            // A concurrent lookup may already have replaced this pair.
            first?.profiles.invalidate();
            // A dispute can require a full scan. Leave it for the next lookup at the limit.
            failures.throwIfExhausted();
            catalogs = await this.#profileCatalogs(app, wanted, failures, !!local, first?.conflict);
            const persistent = conflictingFormats(catalogs);
            if (persistent) {
                persistent.invalidate();
                invalid();
            }
        } else catalogs = first;
        if (catalogs.failed) {
            catalogs.formats.invalidate();
            throw failures.first ?? catalogs.failed;
        }
        const { p, byId } = catalogs;
        const set = p.trash_score_set ?? 'default';
        const scoreFormat = (id: string, name?: string) => {
            const cf = byId.get(id);
            if (!cf) throw new ServiceError('UpstreamError', 'TRaSH Guides', 'The guide profile references a missing custom format.');
            const scores = cf.trash_scores;
            const score = scores && Object.hasOwn(scores, set) ? scores[set] : scores?.default;
            return { id, name: name ?? cf.name, score: score ?? null };
        };
        const scored = Object.entries(p.formatItems).map(([name, id]) => scoreFormat(id, name));
        if (local) {
            const { required, conditional } = catalogs.extra ?? invalid();
            const additions = required.map(id => scoreFormat(id));
            const suggestions = [...conditional].map(([id, condition]) => ({ ...scoreFormat(id), condition }));
            return { ...summary(p), ...compareProfile(local, p, [...scored, ...additions, ...suggestions]) };
        }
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
