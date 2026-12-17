import { compare, unknown } from './core.mjs';

export const EVENT = 'board-comparison';
export const PRICE = 0.025;

export const hasRowFee = prices => Number(prices?.['apify-default-dataset-item']) > 0;

export function budgetAllows(manager) {
    const { isPayPerEvent, perEventPrices } = manager.getPricingInfo();
    return isPayPerEvent === true && Object.hasOwn(perEventPrices ?? {}, EVENT) && !hasRowFee(perEventPrices)
        && manager.calculateMaxEventChargeCountWithinLimit(EVENT) >= 1;
}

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
 * @property {() => boolean | Promise<boolean>} canCharge
 * @property {() => boolean} [hasRowFee]
 * @property {(event: {eventName: string, count: number, idempotencyKey: string}) => Promise<{chargedCount: number}>} charge
 */

/** @param {Ports} io */
async function withinBudget(io) {
    try {
        return await io.canCharge() === true;
    } catch {
        return false;
    }
}

/**
 * Reserve before the external effect. Even if the response is lost, an uncertain
 * charge is never retried. The platform's short idempotency window is a second guard.
 * @param {string} id
 * @param {Ports} io
 */
async function bill(id, io) {
    const key = 'bill-' + id;
    if (!await withinBudget(io)) return 'not_enabled_or_over_budget';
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
    const resumed = saved && saved.runId === io.runId;
    const requested = input && typeof input === 'object' && 'mode' in input ? input.mode : undefined;
    const mode = resumed ? saved.summary.mode : requested;
    const paid = mode === 'snapshot_diff' || mode === 'authorized_board_fetch';
    const refuseDelivery = async () => {
        // A diagnostic row could itself incur a fee. Preserve any checkpointed receipt.
        const { summary } = unknown('budget_or_pricing');
        if (!resumed) await io.write('OUTPUT', summary);
        return summary;
    };
    if (paid ? !await withinBudget(io) : io.hasRowFee?.()) return refuseDelivery();
    let observation;
    if (resumed) {
        // A migration must not count as the next complete observation.
        observation = saved;
    } else {
        const { rows, summary, baseline, baselineKey } = await compare(input, {
            fetchFn: io.fetchFn, loadBaseline: key => io.getShared('base-' + key),
        });
        if (paid && !await withinBudget(io)) return refuseDelivery();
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
