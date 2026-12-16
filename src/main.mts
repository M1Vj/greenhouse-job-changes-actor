import { Actor } from 'apify';
import { EVENT, PRICE, runBatch } from './run.mjs';

await Actor.main(async () => {
    const name = 'greenhouse-changes-' + (Actor.configuration.actorId ?? 'local').toLowerCase();
    let store: ReturnType<typeof Actor.openKeyValueStore> | undefined;
    const shared = () => store ??= Actor.openKeyValueStore(name);
    const input = await Actor.getValue<unknown>(process.env.ACTOR_INPUT_KEY || 'INPUT');
    await runBatch(input ?? {}, {
        runId: Actor.configuration.actorRunId,
        read: key => Actor.getValue(key),
        write: (key, value) => Actor.setValue(key, value),
        push: rows => Actor.pushData(rows),
        getShared: async key => (await shared()).getValue(key),
        putShared: async (key, value) => (await shared()).setValue(key, value),
        claim: async id => {
            // Atomic unique-key insertion across runs. The marker is already handled.
            // No consumer is started and the placeholder URL is never requested.
            const client = Actor.apifyClient;
            const queue = await client.requestQueues().getOrCreate(name + '-claims');
            const marker = await client.requestQueue(queue.id).addRequest({
                url: 'https://comparison.invalid/' + id, uniqueKey: id, handledAt: new Date(),
            });
            return marker.wasAlreadyPresent === false;
        },
        canCharge: () => {
            if (!Actor.isAtHome()) return false;
            const manager = Actor.getChargingManager();
            const { isPayPerEvent, perEventPrices } = manager.getPricingInfo();
            return isPayPerEvent && perEventPrices[EVENT] === PRICE
                && manager.calculateMaxEventChargeCountWithinLimit(EVENT) >= 1;
        },
        charge: event => Actor.charge(event),
    });
});
