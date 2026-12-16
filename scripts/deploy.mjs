import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const ACTOR = '/actors/m1vj~greenhouse-job-changes';
const REPO = 'M1Vj/greenhouse-job-changes-actor';
const requireSafe = (ok, reason) => { if (!ok) throw new Error(reason); };

async function request(url, token, method = 'GET', body = undefined) {
    const response = await fetch(url, {
        method, redirect: 'error', signal: AbortSignal.timeout(90000),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    requireSafe(response.ok, 'Deployment API returned HTTP ' + response.status);
    return response.json();
}

async function verifyMain(sha) {
    const github = path => request('https://api.github.com/repos/' + REPO + path, process.env.GITHUB_TOKEN);
    const head = await github('/commits/main');
    requireSafe(head.sha === sha, 'Refusing an obsolete main commit');
    const ci = await github('/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=' + sha);
    requireSafe(ci.workflow_runs?.some(run => run.head_sha === sha && run.conclusion === 'success'),
        'A successful main CI run is required for this commit');
}

export async function deploy(sha, api, checkMain, pause = wait) {
    requireSafe(/^[a-f0-9]{40}$/.test(sha), 'Invalid commit');
    await checkMain(sha);
    let build = await api(ACTOR + '/builds?version=1.0&tag=staging&waitForFinish=60', 'POST');
    const id = build.id;
    requireSafe(typeof id === 'string' && /^[A-Za-z0-9]+$/.test(id), 'Invalid staging build ID');
    for (let poll = 0; poll < 36 && ['READY', 'RUNNING'].includes(build.status); poll++) {
        await pause(5000);
        build = await api('/actor-builds/' + id);
    }
    requireSafe(build.id === id && build.status === 'SUCCEEDED' && build.gitCommitId === sha
        && typeof build.imageDigest === 'string' && build.imageDigest.trim(), 'Staging build did not verify');
    await checkMain(sha);
    const actor = await api(ACTOR, 'PUT', { taggedBuilds: { latest: { buildId: id } } });
    requireSafe(actor.taggedBuilds?.latest?.buildId === id, 'Promotion could not be verified');
    return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { APIFY_TOKEN, GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA } = process.env;
    if (!APIFY_TOKEN) {
        console.log('::notice::APIFY_TOKEN is not configured. No build requested.');
    } else {
        requireSafe(GITHUB_REPOSITORY === REPO && GITHUB_TOKEN, 'Unexpected deployment context');
        const api = async (path, method, body) =>
            (await request('https://api.apify.com/v2' + path, APIFY_TOKEN, method, body)).data;
        const id = await deploy(GITHUB_SHA, api, verifyMain);
        console.log('Verified latest build ' + id + ' for ' + GITHUB_SHA);
    }
}
