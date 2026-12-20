import * as z from 'zod/v4';
import { hasNaming, hasProfileRead, type ServiceAdapter } from '../services/types.ts';
import { resolveInstance } from './resolveInstance.ts';
import { MediaServer, type TrashGuides } from '../services/trashGuides.ts';

export const TrashInput = z.strictObject({
    app: z.enum(['radarr', 'sonarr']),
    action: z.enum(['profiles', 'profile', 'naming', 'formats', 'sizes', 'compare_naming', 'compare_profile']),
    query: z.string().optional(),
    profile: z.string().min(1).optional(),
    profile_id: z.int().min(1).optional(),
    type: z.string().optional(),
    category: z.string().optional(),
    offset: z.int().min(0).optional(),
    media_server: MediaServer.optional()
});

type Request = z.infer<typeof TrashInput>;
const filters: Record<Request['action'], (keyof Request)[]> = {
    profiles: ['query'], profile: ['profile'], formats: ['category', 'offset'], sizes: ['type'],
    naming: ['media_server'], compare_naming: ['media_server'], compare_profile: ['profile', 'profile_id']
};

export async function readGuide(
    guides: TrashGuides,
    input: Request,
    adapters: readonly ServiceAdapter[],
    instance?: string
) {
    const { app, action, media_server = 'standard' } = input;
    for (const key of Object.keys(input)) {
        if (key !== 'app' && key !== 'action' && !filters[action].some(f => f === key)) {
            throw new Error(`The ${action} action does not take ${key}.`);
        }
    }
    if (instance !== undefined && !action.startsWith('compare_')) {
        throw new Error('Only comparisons take an instance.');
    }
    const selected = () => {
        const full = adapters.find(a => a.type === app && a.id.toLowerCase() === instance?.toLowerCase());
        return full ?? resolveInstance(adapters, app, instance);
    };
    let items: unknown[];
    let page: { total: number; offset: number; truncated: boolean } | undefined;
    switch (action) {
        case 'formats': {
            const formats = await guides.formats(app, input.category);
            const offset = input.offset ?? 0;
            items = formats.slice(offset, offset + 50);
            page = { total: formats.length, offset, truncated: offset + items.length < formats.length };
            break;
        }
        case 'sizes':
            items = await guides.sizes(app, input.type);
            break;
        case 'profiles':
            items = await guides.profiles(app, input.query);
            break;
        case 'compare_profile': {
            if (!input.profile || !input.profile_id) throw new Error('Pass the guide profile and the local profile_id.');
            const adapter = selected();
            if (!hasProfileRead(adapter)) throw new Error('This instance cannot read quality profiles.');
            const record = await adapter.readQualityProfile(input.profile_id);
            items = [await guides.profile(app, input.profile, { instance: adapter.id, id: input.profile_id, record })];
            break;
        }
        case 'profile':
            if (!input.profile) throw new Error('Pass profile with the id from profiles.');
            items = [await guides.profile(app, input.profile)];
            break;
        case 'compare_naming': {
            const adapter = selected();
            if (!hasNaming(adapter)) throw new Error('This instance cannot read naming settings.');
            items = [{ instance: adapter.id, ...await guides.naming(app, media_server, await adapter.readNaming()) }];
            break;
        }
        case 'naming':
            items = [await guides.naming(app, media_server)];
            break;
    }
    const structuredContent = { app, action, items, ...page, degraded: [] };
    return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
}
