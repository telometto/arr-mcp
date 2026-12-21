import * as z from 'zod/v4';
import { applyLimit, DEFAULT_LIMIT, LimitSchema, listText, OffsetSchema } from '../core/shape.ts';
import { hasNaming, hasProfileRead, type ServiceAdapter } from '../services/types.ts';
import { resolveInstance } from './resolveInstance.ts';
import { MediaServer, type TrashGuides } from '../services/trashGuides.ts';

const Action = z.enum(['profiles', 'profile', 'naming', 'formats', 'sizes', 'compare_naming', 'compare_profile']);

export const TrashInput = z.strictObject({
    app: z.enum(['radarr', 'sonarr']),
    action: Action,
    query: z.string().optional(),
    include_hidden: z.boolean().optional(),
    profile: z.string().trim().min(1).optional(),
    profile_id: z.int().min(1).optional(),
    type: z.string().optional(),
    category: z.string().optional(),
    // Apply defaults only to lists. Other actions reject explicit paging arguments.
    limit: LimitSchema.removeDefault().optional(),
    offset: OffsetSchema.removeDefault().optional(),
    media_server: MediaServer.optional()
}, {
    error: issue => {
        if (issue.code !== 'unrecognized_keys') return;
        const action = Action.safeParse(issue.input?.action);
        if (action.success) return `Unknown argument(s): ${issue.keys.join(', ')}. ${usage(action.data)}`;
    }
});

type Request = z.infer<typeof TrashInput>;
type Fields = { required?: (keyof Request)[]; optional?: (keyof Request)[] };
const fields: Record<Request['action'], Fields> = {
    profiles: { optional: ['query', 'include_hidden', 'limit', 'offset'] },
    formats: { optional: ['category', 'limit', 'offset'] },
    sizes: { optional: ['type', 'limit', 'offset'] },
    profile: { required: ['profile'] },
    naming: { optional: ['media_server'] },
    compare_naming: { optional: ['media_server'] },
    compare_profile: { required: ['profile', 'profile_id'] }
};

function usage(action: z.infer<typeof Action>): string {
    const { required = [], optional } = fields[action];
    const keys = ['app', 'action', ...required].join(', ');
    return `Required in trash for ${action}: ${keys}.` + (optional ? ` Optional: ${optional.join(', ')}.` : '');
}

const differenceCount = (n: number) => n === 0 ? 'No differences.' : `${n} difference${n === 1 ? '' : 's'}.`;

function namingText(item: Awaited<ReturnType<TrashGuides['naming']>>, instance: string) {
    const heading = `${instance} naming (${item.media_server}).`;
    if ('differences' in item) {
        return listText(`${heading} ${differenceCount(item.differences.length)}`, item.differences,
            d => `${d.field} ${d.current || 'unset'} -> ${d.recommended}`);
    }
    return listText(heading, Object.entries(item.recommended), ([field, value]) => `${field} = ${value}`);
}

const valueText = (value: string | string[] | boolean | number | null) =>
    Array.isArray(value) ? value.join(', ') || 'none' : value ?? 'unset';

function profileText(item: Awaited<ReturnType<TrashGuides['profile']>>) {
    const title = `${item.name} (${item.id})`;
    if ('differences' in item) {
        const changes = item.differences.map(d => {
            if ('action' in d) {
                if (d.action === 'review') return `Review ${d.name} (local score ${d.current})`;
                if (d.action === 'add') return d.recommended === null ? `Add ${d.name}` : `Add ${d.name} (score ${d.recommended})`;
                return `Rescore ${d.name} ${d.current} -> ${d.recommended}`;
            }
            const label = 'name' in d ? `${d.field} ${d.name}` : d.field;
            return `${label} ${valueText(d.current)} -> ${valueText(d.recommended)}`;
        });
        const count = changes.length === 0 && item.conditional.length > 0
            ? 'No required changes.' : differenceCount(changes.length);
        return listText(`${item.instance} profile ${item.profileId}. ${count}`, [
            `${item.localName} compared with ${title}`,
            ...changes,
            ...item.conditional.map(d => {
                const scores = `${d.current ?? 'missing'} -> ${d.recommended ?? 'no published score'}`;
                return `Conditional (${d.group}) ${d.name} ${scores} ${d.description}`.trimEnd();
            }),
            item.unscored.length ? `No published score for ${item.unscored.join(', ')}` : ''
        ], line => line);
    }
    return listText('TRaSH profile', [
        title, item.description,
        `Cutoff = ${item.cutoff}, upgrades ${item.upgradeAllowed ? 'enabled' : 'disabled'}`,
        `Minimum score ${item.minFormatScore}, cutoff score ${item.cutoffFormatScore}, minimum upgrade score ${item.minUpgradeFormatScore}`,
        item.language ? `Language = ${item.language}` : '',
        ...item.qualities.filter(q => q.allowed).map(q => `Allow ${q.name}${q.items?.length ? ` (${q.items.join(', ')})` : ''}`),
        `Score set = ${item.scoreSet}`,
        ...item.customFormats.map(f => `${f.name} = ${f.score ?? 'no published score'}`)
    ], line => line);
}

export async function readGuide(
    guides: TrashGuides,
    input: Request,
    adapters: readonly ServiceAdapter[],
    instance?: string
) {
    // Both transports enter here before a comparison can read a local instance.
    if ((process.env.ARR_MCP_TRASH_GUIDES ?? 'true').trim().toLowerCase() !== 'true') {
        throw new Error('TRaSH Guides are disabled on this server. Omit trash to read local instance options.');
    }
    const { app, action, media_server = 'standard' } = input;
    const { required = [], optional = [] } = fields[action];
    const allowed = new Set(['app', 'action', ...required, ...optional]);
    const extra = Object.keys(input).filter(key => !allowed.has(key));
    if (extra.length) throw new Error(`The ${action} action does not take ${extra.join(', ')}. ${usage(action)}`);
    if (instance !== undefined && !action.startsWith('compare_')) {
        throw new Error(`Only comparisons take an instance. ${usage(action)}`);
    }
    const selected = () => {
        const full = adapters.find(a => a.type === app && a.id.toLowerCase() === instance?.toLowerCase());
        return full ?? resolveInstance(adapters, app, instance);
    };
    const reply = <T extends { items: unknown[] }>(result: T, text: string) => ({
        content: [{ type: 'text' as const, text }],
        structuredContent: { app, action, ...result, degraded: [] }
    });
    const page = <T>(items: T[], line: (item: T) => string) => {
        const result = applyLimit(items, input.limit ?? DEFAULT_LIMIT, input.offset);
        const offset = result.offset ? ` (offset ${result.offset})` : '';
        const label = app === 'radarr' ? 'Radarr' : 'Sonarr';
        const summary = `${label} ${action}, ${result.returned} of ${result.total}${offset}.`;
        return reply(result, listText(summary, result.items, line));
    };
    switch (action) {
        case 'formats':
            return page(await guides.formats(app, input.category), f => {
                const score = f.defaultScore === null ? 'no default score' : `default score ${f.defaultScore}`;
                return `${f.name} (${f.id}), ${f.categories.join(', ')}, ${score}`;
            });
        case 'sizes':
            return page(await guides.sizes(app, input.type), row => {
                const sizes = row.qualities.map(q => `${q.quality} min ${q.min}, preferred ${q.preferred}, max ${q.max}`);
                return `${row.type} (${row.unit}) ${sizes.join(' | ')}`;
            });
        case 'profiles':
            return page(await guides.profiles(app, input.query, input.include_hidden), p => `${p.name} (${p.id})`);
        case 'compare_profile': {
            if (!input.profile || !input.profile_id) {
                throw new Error(`Pass the guide profile and the local profile_id. ${usage(action)}`);
            }
            const adapter = selected();
            if (!hasProfileRead(adapter)) throw new Error('This instance cannot read quality profiles.');
            const record = await adapter.readQualityProfile(input.profile_id);
            const item = await guides.profile(app, input.profile, { instance: adapter.id, id: input.profile_id, record });
            return reply({ items: [item] }, profileText(item));
        }
        case 'profile': {
            if (!input.profile) throw new Error(`Pass profile with the id from profiles. ${usage(action)}`);
            const item = await guides.profile(app, input.profile);
            return reply({ items: [item] }, profileText(item));
        }
        case 'compare_naming': {
            const adapter = selected();
            if (!hasNaming(adapter)) throw new Error('This instance cannot read naming settings.');
            const item = await guides.naming(app, media_server, await adapter.readNaming());
            return reply({ items: [{ instance: adapter.id, ...item }] }, namingText(item, adapter.id));
        }
        case 'naming': {
            const item = await guides.naming(app, media_server);
            return reply({ items: [item] }, namingText(item, app));
        }
    }
}
