import { compare } from './core.mjs';

export const EVENT = 'board-comparison';
export const PRICE = 0.025;

/**
 * @typedef {object} Ports
 * @property {string | undefined} runId
 * @property {typeof fetch} [fetchFn]
 * @property {(key: string) => Promise<any>} read
 * @property {(key: string, value: unknown) => Promise<void>} write
 * @property {(rows: Record<string, any>[]) => Promise<void>} push
 * @property {(key: string) => Promise<any>} getShared
 * @property {(key: string, value: unknown) => Promise<void>} putShared
 * @property {(comparisonId: string) => Promise<boolean>} claim
 * @property {() => boolean} canCharge
 * @property {(event: {eventName: string, count: number, idempotencyKey: string}) => Promise<{chargedCount: number}>} charge
 */

/**
 * Reserve before the external effect. Even if the response is lost, an uncertain
 * charge is never retried. The platform's short idempotency window is a second guard.
 * @param {string} id
 * @param {Ports} io
 */
async function bill(id, io) {
    const key = 'bill-' + id;
    if (!io.canCharge()) return 'not_enabled_or_over_budget';
    const previous = await io.getShared(key);
    if (previous !== null) return previous?.state === 'charged' ? 'already_charged' : 'prior_attempt';
    if (await io.claim(id) !== true) return 'prior_attempt';
    await io.putShared(key, { state: 'pending' });
    let state;
    try {
        const { chargedCount } = await io.charge({ eventName: EVENT, count: 1, idempotencyKey: id });
        state = chargedCount === 1 ? 'charged' : chargedCount === 0 ? 'not_charged' : 'unresolved';
    } catch {
        state = 'unresolved';
    }
    await io.putShared(key, { state });
    return state;
}

/**
 * @param {unknown} input
 * @param {Ports} io
 */
export async function runBatch(input, io) {
    const saved = io.runId ? await io.read('RUN_STATE') : null;
    let observation;
    if (saved && saved.runId === io.runId) {
        // A migration must not count as the next complete observation.
        observation = saved;
    } else {
        const { rows, summary, baseline, baselineKey } = await compare(input, {
            fetchFn: io.fetchFn, loadBaseline: key => io.getShared('base-' + key),
        });
        if (rows.length) await io.push(rows);
        await io.write('OUTPUT', summary);
        if (!baseline) return summary;
        await io.write('NEXT_BASELINE', baseline);
        observation = { runId: io.runId, summary, baselineKey, baseline };
        if (io.runId) await io.write('RUN_STATE', observation);
    }

    const { summary, baselineKey, baseline } = observation;
    if (baselineKey) await io.putShared('base-' + baselineKey, baseline);
    if (summary.status === 'ok' && !summary.truncated && summary.chargeable === true
        && summary.mode !== 'synthetic_demo') {
        const state = await bill(summary.comparisonId, io);
        await io.write('BILLING', { comparisonId: summary.comparisonId, state });
    }
    return summary;
}
