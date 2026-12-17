import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deploy } from '../scripts/deploy.mjs';
import { EVENT, PRICE } from '../src/run.mjs';
import { compare } from '../src/core.mjs';

const read = name => readFileSync(new URL('../.actor/' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const actor = json('actor.json');

test('Store README has zero forbidden terms, external links or alternate payment paths', () => {
    const readme = read(actor.readme);
    const forbidden = /worker|workers\.dev|x402|usdc|rapidapi|api[_ ]?key|payto|payment_mode|402|smithery|ghcr/i;
    assert.doesNotMatch(readme, forbidden);
    assert.doesNotMatch(readme, /https?:|www\.|mailto:|paypal|stripe|\]\(/i);
    assert.ok(readme.startsWith('# ' + actor.title));
    assert.match(readme, /\$0\.025/);
    assert.match(readme, /synthetic_demo/);
    assert.match(readme, /unknown/);
});

test('manifest, pricing, sample input, sample output and the default table agree', async () => {
    assert.equal(actor.usesStandbyMode, false);
    assert.deepEqual(actor.defaultRunOptions, { timeoutSecs: 300, memoryMbytes: 1024 });
    assert.equal(actor.dockerfile, '../Dockerfile');
    assert.match(read(actor.dockerfile), /^FROM node:22-/);
    assert.equal(actor.readme, './README.md');
    const input = json(actor.input);
    assert.deepEqual(input.required, ['mode']);
    assert.deepEqual(input.properties.mode.enum, ['synthetic_demo', 'snapshot_diff', 'authorized_board_fetch']);
    assert.equal(input.properties.mode.default, 'synthetic_demo');
    assert.equal(input.properties.mode.prefill, 'synthetic_demo');
    assert.equal(input.properties.maxJobs.maximum, 250);
    assert.equal(input.properties.maxJobs.default, 250);
    assert.equal(input.properties.authorizedToAccessBoard.default, false);
    assert.equal(json(actor.output).properties.summary.template, '{{links.apiDefaultKeyValueStoreUrl}}/records/OUTPUT');
    const view = json(actor.storages.dataset).views.changes;
    const { rows } = await compare({});
    assert.deepEqual(view.transformation.fields, Object.keys(view.display.properties));
    for (const key of Object.keys(rows[0])) assert.ok(view.transformation.fields.includes(key), key);
    const events = json('pay_per_event.json');
    assert.deepEqual(Object.keys(events), ['board-comparison']);
    assert.equal(events[EVENT].eventPriceUsd, PRICE);
    assert.equal(PRICE, 0.025);
    const example = JSON.parse(read(actor.readme).split('\x60\x60\x60json\n')[1].split('\x60\x60\x60')[0]);
    assert.equal((await compare(example)).rows[0].status, 'changed');
});

const sha = 'a'.repeat(40);
const good = { id: 'build42', status: 'SUCCEEDED', gitCommitId: sha, imageDigest: 'result-digest' };
const latest = { taggedBuilds: { latest: { buildId: good.id } } };
const actorPath = '/actors/m1vj~greenhouse-job-changes';
const noop = async () => {};

test('deployment verifies staging, commit, digest and current main before promotion', async () => {
    const calls = [];
    const api = async (path, method, body) => {
        calls.push([path, method, body]);
        if (method === 'POST') return { id: good.id, status: 'RUNNING' };
        if (method === 'PUT') return latest;
        return good;
    };
    await deploy(sha, api, async commit => { calls.push(commit); }, noop);
    assert.deepEqual(calls, [
        sha, [actorPath + '/builds?version=1.0&tag=staging&waitForFinish=60', 'POST', undefined],
        ['/actor-builds/build42', undefined, undefined], sha, [actorPath, 'PUT', latest],
    ]);
});

test('failed, stale, mismatched, timed out or unverifiable builds cannot promote', async () => {
    for (const change of [{ id: '../build' }, { status: 'FAILED' }, { status: 'RUNNING' },
        { gitCommitId: 'b'.repeat(40) }, { imageDigest: '' }, { imageDigest: ' ' }]) {
        let writes = 0;
        await assert.rejects(deploy(sha, async (_, method) => {
            if (method === 'PUT') writes++;
            return { ...good, ...change };
        }, noop, noop));
        assert.equal(writes, 0);
    }
    let checks = 0;
    await assert.rejects(deploy(sha, async () => good, async () => {
        if (++checks === 2) throw new Error('head advanced');
    }), /head advanced/);
    await assert.rejects(deploy(sha, async () => good, noop), /Promotion could not be verified/);
});
