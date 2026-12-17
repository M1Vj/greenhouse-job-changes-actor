import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { compare } from '../src/core.mjs';
import { budgetAllows, EVENT, hasRowFee, runBatch } from '../src/run.mjs';

const job = (id, title = 'Engineer') => ({
    id, title, location: { name: 'Remote' }, departments: [{ name: 'Design' }, { name: 'Web' }],
    updated_at: '2026-01-01T00:00:00Z', absolute_url: 'https://job-boards.greenhouse.io/sample/jobs/' + id,
});
const manual = (previousJobs, currentJobs, extra = {}) =>
    ({ mode: 'snapshot_diff', boardToken: 'sample', previousJobs, currentJobs, ...extra });
const live = { mode: 'authorized_board_fetch', boardToken: 'sample', authorizedToAccessBoard: true, baselineKey: 'pilot' };
const feed = jobs => Response.json({ jobs, meta: { total: jobs.length } });
const hash = data => createHash('sha256').update(data).digest('hex');
const baseline = { boardToken: 'sample', previousJobs: [job(1)], priorMissingIds: [] };

function harness(response, shared = new Map([['base-pilot', structuredClone(baseline)]]), claims = new Set()) {
    const calls = { writes: new Map(), rows: [], charges: [], reads: [], shared, claims, requests: [] };
    const io = {
        runId: 'run1',
        fetchFn: async (url, options) => {
            calls.requests.push({ url, options });
            return response();
        },
        read: async key => calls.writes.get(key) ?? null,
        write: async (key, value) => { calls.writes.set(key, structuredClone(value)); },
        push: async rows => { calls.rows.push(...rows); },
        getShared: async key => { calls.reads.push(key); return shared.get(key) ?? null; },
        putShared: async (key, value) => { shared.set(key, structuredClone(value)); },
        claim: async id => {
            if (claims.has(id)) return false;
            claims.add(id);
            return true;
        },
        charge: async event => { calls.charges.push(event); return { chargedCount: 1 }; },
        canCharge: () => true,
    };
    return { calls, io };
}

test('one-click sample covers all outcomes, has a verifiable receipt and never calls storage for billing', async () => {
    const { io, calls } = harness();
    let checks = 0;
    io.canCharge = () => { checks++; return false; };
    const summary = await runBatch({}, io);
    assert.equal(checks, 0);
    assert.deepEqual(summary.counts, { new: 2, changed: 1, provisional_missing: 1, confirmed_missing: 1, unchanged: 1 });
    assert.equal(calls.rows.length, 6);
    assert.ok(calls.rows.some(row => row.reopened));
    const { receiptSha256, ...body } = calls.writes.get('OUTPUT');
    assert.equal(receiptSha256, hash(JSON.stringify(body)));
    assert.equal(body.comparisonId, hash(body.boardToken + body.priorDigest + body.currentDigest));
    assert.deepEqual([calls.requests, calls.charges, calls.reads], [[], [], []]);
    assert.equal(calls.claims.size, 0);
});

test('record and department order, equivalent timestamps and identical duplicates do not change the comparison', async () => {
    const a = job(1), b = job(2);
    const clone = { ...b, location: 'Remote', departments: ['Web', 'Design', 'Design'], updated_at: '2026-01-01T08:00:00+08:00' };
    const first = await compare(manual([a, b], [b, a]));
    const second = await compare(manual([b, a, a], [a, clone, b]));
    assert.equal(second.summary.comparisonId, first.summary.comparisonId);
    assert.deepEqual(first.rows, second.rows);
    assert.deepEqual(second.summary.duplicateIds, { previous: ['1'], current: ['2'] });
    assert.equal(second.summary.counts.unchanged, 2);
    const { recordSha256, ...record } = first.baseline.previousJobs[0];
    assert.equal(recordSha256, hash(JSON.stringify(record)));
});

test('only allowlisted fields survive and all five edits carry exact prior/current pairs', async () => {
    const after = {
        jobId: '1', title: 'Lead', location: 'Manila', departments: ['Operations'],
        updatedAt: '2026-02-01T00:00:00Z', absoluteUrl: 'https://jobs.example.org/role?campaign=discard#discard',
        content: 'discard', applications: ['discard'], metadata: 'discard',
    };
    const result = await compare(manual([job(1)], [after]));
    assert.equal(result.rows[0].status, 'changed');
    assert.deepEqual(result.rows[0].changedFields, {
        title: { prior: 'Engineer', current: 'Lead' },
        location: { prior: 'Remote', current: 'Manila' },
        departments: { prior: ['Design', 'Web'], current: ['Operations'] },
        updatedAt: { prior: '2026-01-01T00:00:00.000Z', current: '2026-02-01T00:00:00.000Z' },
        absoluteUrl: { prior: job(1).absolute_url, current: null },
    });
    assert.ok(!JSON.stringify(result).includes('discard'));
});

test('real job titles and matching embedded links survive a complete board fetch', async () => {
    const titles = ['Engineer II (2024-2025 Cohort)', 'Sales Rep, $100 000 - 120 000', '-Remote Contractor', 'Eng@Acme Labs'];
    const embed = 'https://boards.greenhouse.io/embed/job_app?for=example&token=1';
    const jobs = titles.map((title, i) => ({
        ...job(i + 1, title),
        absolute_url: [embed, 'https://jobs.example.org/careers?gh_jid=2', 'https://job-boards.greenhouse.io/example/jobs/3',
            'https://job-boards.greenhouse.io/embed/job_app?token=4&for=example&tracking=discard'][i],
    }));
    const { io, calls } = harness(() => feed(jobs), new Map());
    const result = await runBatch({ ...live, boardToken: 'example' }, io);
    assert.equal(result.status, 'ok');
    assert.deepEqual(calls.rows.map(r => r.title), titles);
    assert.deepEqual(calls.rows.map(r => r.absoluteUrl), [
        embed, null, jobs[2].absolute_url, 'https://job-boards.greenhouse.io/embed/job_app?for=example&token=4',
    ]);
    assert.equal(calls.charges.length, 1);
});

test('spreadsheet expressions are escaped once, including on baseline reuse', async () => {
    const titles = ['=FORMULA', '+SUM(A1)', '-1+2', '@SUM(A1)', '=' + 'x'.repeat(255)];
    const jobs = titles.map((title, i) => job(i + 1, title));
    const result = await compare(manual([], jobs));
    assert.deepEqual(result.rows.map(row => row.title), titles.map(title => "'" + title));
    const next = await compare({ ...result.baseline, mode: 'snapshot_diff', currentJobs: jobs });
    assert.equal(next.summary.counts.unchanged, jobs.length);
});

test('first complete absence is provisional, second confirms, and a return is flagged', async () => {
    const first = await compare(manual([job(1)], []));
    assert.equal(first.rows[0].status, 'provisional_missing');
    assert.deepEqual(first.baseline.priorMissingIds, ['1']);
    const second = await compare({ ...first.baseline, mode: 'snapshot_diff', currentJobs: [] });
    assert.equal(second.rows[0].status, 'confirmed_missing');
    assert.equal(second.rows[0].title, null);
    assert.deepEqual(second.baseline.priorMissingIds, []);
    const returned = await compare({ ...first.baseline, mode: 'snapshot_diff', currentJobs: [job(1)] });
    assert.equal(returned.rows[0].reopened, true);
    assert.equal(returned.rows[0].status, 'new');
    const retained = await compare(manual([job(1)], [job(1, 'Lead')], { priorMissingIds: [1] }));
    assert.equal(retained.rows[0].status, 'changed');
    assert.equal(retained.rows[0].reopened, true);
});

test('a fetch uses only the fixed GET URL and observes the named baseline across runs', async () => {
    const { io, calls } = harness(() => feed([]));
    const first = await runBatch(live, io);
    const { url, options } = calls.requests[0];
    assert.equal(url, 'https://boards-api.greenhouse.io/v1/boards/sample/jobs');
    assert.deepEqual({ ...options, signal: undefined }, { method: 'GET', redirect: 'error', credentials: 'omit', signal: undefined });
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(first.counts.provisional_missing, 1);
    await runBatch(live, io);
    assert.equal(calls.requests.length, 1);
    assert.equal(calls.rows.length, 1);
    assert.equal(calls.charges.length, 1);
    io.runId = 'run2';
    io.fetchFn = async () => new Response('', { status: 429 });
    assert.equal((await runBatch(live, io)).status, 'unknown');
    assert.deepEqual(calls.shared.get('base-pilot').priorMissingIds, ['1']);
    io.runId = 'run3';
    io.fetchFn = async () => feed([]);
    const final = await runBatch(live, io);
    assert.equal(final.counts.confirmed_missing, 1);
    assert.equal(calls.charges.length, 2);
});

test('first named fetch stores a minimal baseline and accepts an API listing with no departments', async () => {
    const { departments, ...listing } = job(4);
    const { io, calls } = harness(() => feed([{ ...listing, content: 'never-save' }]), new Map());
    assert.equal((await runBatch(live, io)).counts.new, 1);
    assert.deepEqual(calls.rows[0].departments, []);
    assert.equal(JSON.stringify([...calls.shared]).includes('never-save'), false);
    assert.equal(calls.shared.get('base-pilot').previousJobs[0].jobId, '4');
});

const oversized = Array.from({ length: 251 }, (_, i) => job(i + 1));
const faults = [
    ...[201, 301, 403, 404, 429, 500].map(status => ['HTTP ' + status, () => new Response('', { status }), 'http_' + status]),
    ['timeout', () => { throw new DOMException('private error', 'TimeoutError'); }, 'timeout'],
    ['network failure', () => { throw new Error('private error'); }, 'fetch_failed'],
    ['malformed JSON', () => new Response('bad'), 'malformed_json', true],
    ['missing total', () => Response.json({ jobs: [] }), 'incomplete_feed', true],
    ['wrong total', () => Response.json({ jobs: [], meta: { total: 1 } }), 'incomplete_feed', true],
    ['truncated', () => Response.json({ jobs: [], meta: { total: 0 }, truncated: true }), 'incomplete_feed', true],
    ['partial response', () => new Response('{}', { headers: { 'content-range': 'items 0-9/12' } }), 'incomplete_feed', true],
    ['incomplete listing', () => feed([{ id: 2 }]), 'incomplete_record', true],
    ['malformed listing', () => feed([null]), 'incomplete_record', true],
    ['251 jobs', () => feed(oversized), 'job_limit_exceeded', true],
    ['smaller custom limit', () => feed([job(1), job(2)]), 'job_limit_exceeded', true, { maxJobs: 1 }],
    ['conflicting duplicate', () => feed([job(1), job(1, 'Writer')]), 'conflicting_duplicates', true],
    ['board mismatch', () => feed([{ ...job(1), boardToken: 'other' }]), 'board_mismatch'],
    ['foreign URL', () => feed([{ ...job(1), absolute_url: 'https://boards.greenhouse.io/other/jobs/1' }]), 'board_mismatch'],
    ...['for=other&token=1', 'for=sample&token=2', 'for=sample&token=1&token=2'].map(query =>
        ['foreign embed ' + query, () => feed([{ ...job(1), absolute_url: 'https://boards.greenhouse.io/embed/job_app?' + query }]), 'board_mismatch']),
    ['feed mismatch', () => Response.json({ board_token: 'other', jobs: [], meta: { total: 0 } }), 'board_mismatch'],
];

for (const [name, response, reason, truncated = false, override] of faults) {
    test(name + ' -> unknown, preserves the baseline and skips billing', async () => {
        const { io, calls } = harness(response);
        const summary = await runBatch({ ...live, ...override }, io);
        assert.deepEqual(calls.rows, [{ status: 'unknown', reason, truncated }]);
        assert.equal(summary.reason, reason);
        assert.equal(summary.chargeable, false);
        assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
        assert.deepEqual([...calls.writes.keys()], ['OUTPUT']);
        assert.equal(calls.charges.length + calls.claims.size, 0);
    });
}

test('invalid data, consent, tokens and ambiguous baselines cannot reach a board or billing', async () => {
    for (const input of [
        ...['', '../jobs', 'a/b', '_abc', 'a?b', 'a\n', 'a'.repeat(101), 'https://example.org', 1].map(boardToken => ({ ...live, boardToken })),
        ...[undefined, false, 'true', 1].map(authorizedToAccessBoard => ({ ...live, authorizedToAccessBoard })),
        ...[251, 0, -1, 0.5, '100'].map(maxJobs => ({ ...live, maxJobs })),
        { ...live, baselineKey: '../OUTPUT' }, { ...live, previousJobs: [] }, { ...live, currentJobs: [] },
        { ...live, mode: 'other' }, manual([], undefined), manual([job(1), job(1, 'Writer')], []),
        manual([], oversized), manual([], [], { truncated: true }), manual([], [{ id: 0, title: 'Engineer' }]),
        manual([], [job(1, 'example@example.invalid')]), manual([], [job(1, 'Call +1 (555) 123-4567')]),
        manual([], [job(1, 'Recruiter 555.123.4567')]), manual([], [job(1, 'Call +15551234567')]),
        manual([], [{ ...job(1), absolute_url: 'javascript:void(0)' }]),
        manual([], [{ ...job(1), absolute_url: 'https://example.org/contact%40example.invalid' }]),
        manual([], [{ ...job(1), boardToken: 'other' }]), manual([], [], { priorMissingIds: ['bad'] }),
    ]) {
        const { io, calls } = harness();
        const result = await runBatch(input, io);
        assert.equal(result.status, 'unknown');
        assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
        assert.equal(calls.requests.length + calls.charges.length + calls.claims.size, 0);
    }
});

test('a corrupt or inaccessible saved baseline cannot silently become a first run', async () => {
    for (const saved of [{}, { ...baseline, boardToken: 'another' }, { ...baseline, truncated: true }, undefined]) {
        const { io, calls } = harness();
        io.getShared = async () => {
            if (saved === undefined) throw new Error('unavailable');
            return saved;
        };
        assert.equal((await runBatch(live, io)).status, 'unknown');
        assert.equal(calls.requests.length + calls.charges.length, 0);
        assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
    }
});

test('sequential and simultaneous identical comparisons share one durable reservation', async () => {
    const shared = new Map(), claims = new Set();
    const a = harness(null, shared, claims), b = harness(null, shared, claims);
    const input = manual([job(2), job(1)], [job(3)]);
    const [result] = await Promise.all([runBatch(input, a.io), runBatch(input, b.io)]);
    const retry = harness(null, shared, claims);
    await runBatch(manual([job(1), job(2)], [job(3)]), retry.io);
    assert.deepEqual([...a.calls.charges, ...b.calls.charges, ...retry.calls.charges], [
        { eventName: 'board-comparison', count: 1, idempotencyKey: result.comparisonId },
    ]);
    assert.equal(retry.calls.writes.get('BILLING').state, 'already_charged');
    assert.equal(a.calls.requests.length + b.calls.requests.length + retry.calls.requests.length, 0);
});

test('ambiguous and denied billing outcomes never generate a second attempt', async () => {
    for (const outcome of ['unresolved', 'not_charged']) {
        const { io, calls } = harness();
        io.charge = async event => {
            calls.charges.push(event);
            if (outcome === 'unresolved') throw new Error('connection lost');
            return { chargedCount: 0 };
        };
        const input = manual([], []);
        await runBatch(input, io);
        assert.equal(calls.writes.get('BILLING').state, outcome);
        io.runId = 'run2';
        await runBatch(input, io);
        assert.equal(calls.charges.length, 1);
        assert.equal(calls.writes.get('BILLING').state, 'prior_attempt');
    }
});

for (const [name, perEventPrices, remaining, allowed] of [
    ['default start fee', { [EVENT]: 0.025, 'apify-actor-start': 0.00005 }, 1, true],
    ['tiered price', { [EVENT]: 0 }, 1, true],
    ['exhausted tier', { [EVENT]: 0 }, 0, false],
    ['automatic row fee', { [EVENT]: 0.025, 'apify-default-dataset-item': 0.0005 }, 1, false],
    ['inherited event', Object.create({ [EVENT]: 0.025 }), 1, false],
    ['missing price map', undefined, 1, false],
]) {
    test(name + ' respects the event and remaining budget', async () => {
        const { io, calls } = harness();
        io.canCharge = () => budgetAllows({
            getPricingInfo: () => ({ isPayPerEvent: true, perEventPrices }),
            calculateMaxEventChargeCountWithinLimit: name => name === EVENT ? remaining : 0,
        });
        const result = await runBatch(manual([], [job(1)]), io);
        assert.equal(result.status, allowed ? 'ok' : 'unknown');
        assert.equal(calls.rows.length, allowed ? 1 : 0);
        assert.deepEqual(calls.charges.map(c => [c.eventName, c.count]), allowed ? [[EVENT, 1]] : []);
    });
}

test('an automatic row fee blocks sample rows without requiring a paid event', async () => {
    const { io, calls } = harness();
    io.hasRowFee = () => hasRowFee({ 'apify-default-dataset-item': 0.0005 });
    assert.equal((await runBatch({}, io)).reason, 'budget_or_pricing');
    assert.equal(calls.rows.length + calls.charges.length, 0);
});

for (const input of [manual([job(1)], [job(1, 'Lead')]), live]) {
    test(input.mode + ' refuses low or unavailable budget before any delivery or baseline changes', async () => {
        for (const check of [() => false, () => { throw new Error('unavailable'); }, async () => false]) {
            const { io, calls } = harness(() => feed([job(2)]));
            io.canCharge = check;
            const result = await runBatch(input, io);
            assert.equal(result.status, 'unknown');
            assert.equal(result.reason, 'budget_or_pricing');
            assert.equal(result.chargeable, false);
            assert.deepEqual([...calls.writes], [['OUTPUT', result]]);
            assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
            assert.deepEqual([calls.rows, calls.requests, calls.charges, calls.claims.size], [[], [], [], 0]);
        }
    });
}

test('a budget exhausted during a fetch blocks delivery and preserves the named baseline', async () => {
    const { io, calls } = harness(() => feed([job(2)]));
    io.canCharge = () => calls.requests.length === 0;
    const result = await runBatch(live, io);
    assert.equal(result.reason, 'budget_or_pricing');
    assert.deepEqual([...calls.writes], [['OUTPUT', result]]);
    assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
    assert.equal(calls.rows.length + calls.charges.length + calls.claims.size, 0);
});

test('a resumed comparison with no budget cannot advance a saved baseline', async () => {
    const { io, calls } = harness();
    const prior = await compare(manual([], [job(2)]));
    calls.writes.set('RUN_STATE', { ...prior, runId: io.runId, baselineKey: 'pilot' });
    calls.writes.set('OUTPUT', prior.summary);
    io.canCharge = () => false;
    assert.equal((await runBatch(live, io)).reason, 'budget_or_pricing');
    assert.deepEqual(calls.writes.get('OUTPUT'), prior.summary);
    assert.deepEqual([...calls.shared], [['base-pilot', baseline]]);
    assert.equal(calls.rows.length + calls.charges.length + calls.claims.size, 0);
});

test('failed output or baseline persistence and an unavailable budget cause no charge', async () => {
    for (const port of ['push', 'write', 'putShared', 'claim']) {
        const { io, calls } = harness(() => feed([job(2)]));
        io[port] = async () => { throw new Error('unavailable'); };
        await assert.rejects(runBatch(live, io), /unavailable/);
        assert.equal(calls.charges.length, 0);
    }
    const { io, calls } = harness();
    io.canCharge = () => false;
    await runBatch(manual([], []), io);
    assert.equal(calls.claims.size + calls.charges.length, 0);
});
