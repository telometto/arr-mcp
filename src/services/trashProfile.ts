import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fencer } from '../core/fence.ts';
import type { ArrQualityProfileRecord } from './types.ts';

const text = z.string().min(1);
const settings = z.object({
    upgradeAllowed: z.boolean(), minFormatScore: z.int(), cutoffFormatScore: z.int(), minUpgradeFormatScore: z.int()
});
const quality = z.object({ id: z.int(), name: text });
const single = z.object({ quality, allowed: z.boolean() });
const group = quality.extend({ allowed: z.boolean(), items: z.array(single).min(1) });
const localProfile = settings.extend({
    id: z.int(), name: text, cutoff: z.int(),
    language: z.object({ name: text }).nullish(),
    items: z.array(z.union([single, group])).min(1),
    formatItems: z.array(z.object({ name: text, score: z.int() }))
});

export type LocalProfile = { instance: string; id: number; record: ArrQualityProfileRecord };

type Recommendation = z.infer<typeof settings> & {
    cutoff: string;
    language?: string | undefined;
    items: { name: string; allowed: boolean; items?: string[] | undefined }[];
};

const guide = fencer('trash');

/** Compare raw values, but project only fenced labels and the fields that differ. */
export function compareProfile(local: LocalProfile, target: Recommendation, formats: {
    name: string;
    score: number | null;
    condition?: { group: string; description: string };
}[]) {
    const parsed = localProfile.safeParse(local.record);
    if (!parsed.success || parsed.data.id !== local.id) {
        throw new ServiceError('UpstreamError', local.instance, 'Invalid quality profile response.');
    }
    const p = parsed.data;
    const display = fencer(local.instance);
    const differences = [];
    for (const field of ['upgradeAllowed', 'minFormatScore', 'cutoffFormatScore', 'minUpgradeFormatScore'] as const) {
        if (p[field] !== target[field]) differences.push({ field, current: p[field], recommended: target[field] });
    }
    if (target.language && target.language !== p.language?.name) {
        differences.push({
            field: 'language', current: p.language ? display(p.language.name, 'language') : null,
            recommended: guide(target.language, 'language')
        });
    }

    // An arr cutoff names either a group id or an individual quality id.
    const rows = p.items.map(item => 'quality' in item
        ? { ...item.quality, allowed: item.allowed, items: [] }
        : { ...item, items: item.items.map(child => child.quality.name) });
    const cutoff = rows.find(row => row.id === p.cutoff)?.name;
    if (cutoff !== target.cutoff) {
        differences.push({ field: 'cutoff', current: cutoff ? display(cutoff, 'quality') : p.cutoff, recommended: guide(target.cutoff, 'quality') });
    }
    const allowed = new Map(rows.filter(q => q.allowed).map(q => [q.name, q.items]));
    // Both APIs list the lowest priority first. Compare only shared, enabled
    // rows so adding a quality never looks like a reorder. Group members tie.
    const wanted = target.items.filter(q => q.allowed);
    const recommended = wanted.map(q => q.name).filter(name => allowed.has(name));
    const current = [...allowed.keys()].reverse().filter(name => recommended.includes(name));
    if (current.some((name, i) => name !== recommended[i])) {
        differences.push({
            field: 'qualityOrder', current: current.map(name => display(name, 'quality')),
            recommended: recommended.map(name => guide(name, 'quality'))
        });
    }
    for (const q of wanted) {
        const children = allowed.get(q.name);
        const name = guide(q.name, 'quality');
        if (!children) {
            differences.push({ field: 'quality', name, current: false, recommended: true });
        } else if (children.length !== (q.items?.length ?? 0) || children.some(c => !q.items?.includes(c))) {
            differences.push({
                field: 'group', name, current: children.map(c => display(c, 'quality')),
                recommended: (q.items ?? []).map(c => guide(c, 'quality'))
            });
        }
        allowed.delete(q.name);
    }
    for (const name of allowed.keys()) {
        differences.push({ field: 'quality', name: display(name, 'quality'), current: true, recommended: false });
    }

    // The local API has only local ids. Match format names, including zero scores.
    const scores = new Map(p.formatItems.map(f => [f.name, f.score]));
    const unscored = [];
    const conditional = [];
    for (const { name, score, condition } of formats) {
        const current = scores.get(name);
        const label = guide(name, 'format');
        if (score === null) unscored.push(label);
        if (current === undefined || (score !== null && score !== current)) {
            const values = { name: label, current: current ?? null, recommended: score };
            if (condition) {
                conditional.push({
                    ...values, group: guide(condition.group, 'group'), description: guide(condition.description, 'description')
                });
            } else {
                differences.push({ field: 'format', ...values, action: current === undefined ? 'add' : 'rescore' });
            }
        }
        scores.delete(name);
    }
    for (const [name, current] of scores) {
        if (current !== 0) differences.push({ field: 'format', name: display(name, 'format'), current, recommended: null, action: 'review' });
    }
    return { instance: local.instance, profileId: local.id, localName: display(p.name, 'profile'), differences, conditional, unscored };
}
