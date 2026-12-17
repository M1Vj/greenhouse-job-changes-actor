import { createHash } from 'node:crypto';

const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/;
const FIELDS = ['title', 'location', 'departments', 'updatedAt', 'absoluteUrl'];
const MAX_BYTES = 4 * 1024 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha256(JSON.stringify(value));
/** @returns {value is Record<string, any>} */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class Invalid extends Error {
    constructor(code, truncated = false) {
        super(code);
        this.truncated = truncated;
    }
}

function requireValid(condition, code = 'invalid_record', truncated = false) {
    if (!condition) throw new Invalid(code, truncated);
}

function jobId(value) {
    const id = String(value);
    requireValid((typeof value === 'string' || Number.isSafeInteger(value)) && /^[1-9]\d{0,19}$/.test(id));
    return id;
}

const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE = /(?:^|[^\d])(?:\+\d{10,15}|(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\d{3}[\s.-])\d{3}[\s.-]\d{4})(?!\d)/;

function text(value, max = 256) {
    // A reused baseline can already include the spreadsheet escape.
    requireValid(typeof value === 'string' && value.trim() && value.length <= max + Number(/^'[=+@-]/.test(value)));
    const clean = value.trim().normalize('NFC');
    requireValid(!/[\p{Cc}<>]/u.test(clean) && !EMAIL.test(clean) && !PHONE.test(clean));
    const plainHyphenatedTitle = /^-[\p{L}][\p{L}\p{M} ]*$/u.test(clean);
    return /^[=+@-]/.test(clean) && !plainHyphenatedTitle ? "'" + clean : clean;
}

function listingUrl(value, token, id) {
    if (value == null) return null;
    requireValid(typeof value === 'string' && value.length < 2048 && URL.canParse(value));
    const url = new URL(value);
    requireValid(url.protocol === 'https:' && !url.username && !url.password && !url.port);
    let path;
    try { path = decodeURIComponent(url.pathname); } catch { throw new Invalid('invalid_record'); }
    requireValid(!/[@\p{Cc}]/u.test(path));
    if (!/^(?:job-boards|boards)(?:\.eu)?\.greenhouse\.io$/.test(url.hostname)) return null;
    const query = url.searchParams;
    requireValid(query.getAll('gh_jid').every(value => value === id), 'board_mismatch');
    if (path === '/embed/job_app' || path === '/embed/job_app/') {
        requireValid(query.getAll('for').length === 1 && query.get('for') === token
            && query.getAll('token').length === 1 && query.get('token') === id, 'board_mismatch');
        return url.origin + '/embed/job_app?for=' + token + '&token=' + id;
    }
    const listing = '/' + token + '/jobs/' + id;
    requireValid(path === listing || path === listing + '/', 'board_mismatch');
    return url.origin + listing + (query.has('gh_jid') ? '?gh_jid=' + id : '');
}

function normalize(raw, boardToken, live) {
    requireValid(object(raw));
    if ('boardToken' in raw) requireValid(raw.boardToken === boardToken, 'board_mismatch');
    if ('board_token' in raw) requireValid(raw.board_token === boardToken, 'board_mismatch');
    const id = jobId(raw.id ?? raw.jobId);
    if ('jobId' in raw) requireValid(jobId(raw.jobId) === id, 'conflicting_id');
    const location = object(raw.location) ? raw.location.name : raw.location;
    const departments = raw.departments ?? [];
    const date = raw.updated_at ?? raw.updatedAt;
    const link = raw.absolute_url ?? raw.absoluteUrl;
    if (live) {
        requireValid(raw.id != null && raw.title && location && raw.updated_at && raw.absolute_url,
            'incomplete_record', true);
    }
    requireValid(Array.isArray(departments) && departments.length <= 100);
    if (date != null) {
        requireValid(typeof date === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(date)
            && Number.isFinite(Date.parse(date)));
    }
    const record = {
        boardToken,
        jobId: id,
        title: text(raw.title),
        location: location == null ? null : text(location),
        departments: [...new Set(departments.map(d => text(object(d) ? d.name : d)))].sort(),
        updatedAt: date == null ? null : new Date(date).toISOString(),
        absoluteUrl: listingUrl(link, boardToken, id),
    };
    return { ...record, recordSha256: digest(record) };
}

function snapshot(jobs, token, max, live = false) {
    requireValid(Array.isArray(jobs), 'incomplete_snapshot', true);
    requireValid(jobs.length <= max, 'job_limit_exceeded', true);
    const byId = new Map();
    const duplicates = new Set();
    for (const job of jobs) {
        const record = normalize(job, token, live);
        const old = byId.get(record.jobId);
        if (old) {
            requireValid(old.recordSha256 === record.recordSha256, 'conflicting_duplicates', true);
            duplicates.add(record.jobId);
        }
        byId.set(record.jobId, record);
    }
    const ids = [...byId.keys()].sort();
    return { byId, jobs: ids.map(id => byId.get(id)), duplicates: [...duplicates].sort() };
}

async function readBoard(token, max, fetchFn) {
    const signal = AbortSignal.timeout(10000);
    try {
        const url = 'https://boards-api.greenhouse.io/v1/boards/' + token + '/jobs';
        const response = await fetchFn(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal });
        requireValid(response.status === 200, 'http_' + response.status);
        requireValid(!response.redirected && (!response.url || response.url === url), 'unexpected_response_url');
        requireValid(response.body && !response.headers.has('content-range'), 'incomplete_feed', true);
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
            size += chunk.byteLength;
            requireValid(size <= MAX_BYTES, 'response_too_large', true);
            chunks.push(chunk);
        }
        let feed;
        try {
            feed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        } catch {
            throw new Invalid('malformed_json', true);
        }
        requireValid(object(feed) && Array.isArray(feed.jobs) && feed.meta?.total === feed.jobs.length
            && !feed.truncated && !feed.meta.truncated && !feed.meta.next && !feed.meta.next_page,
            'incomplete_feed', true);
        for (const source of [feed, feed.meta]) {
            for (const key of ['boardToken', 'board_token']) {
                if (key in source) requireValid(source[key] === token, 'board_mismatch');
            }
        }
        return snapshot(feed.jobs, token, max, true);
    } catch (error) {
        if (error instanceof Invalid) {
            if (error.message === 'invalid_record') throw new Invalid('incomplete_record', true);
            throw error;
        }
        const timeout = signal.aborted || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name));
        throw new Invalid(timeout ? 'timeout' : 'fetch_failed');
    }
}

function demo() {
    const role = (id, title) => ({ id, title, location: 'Remote', departments: ['Product'] });
    return {
        mode: 'synthetic_demo', boardToken: 'example', priorMissingIds: ['4', '6'],
        previousJobs: [role(1, 'Designer'), role(2, 'Engineer'), role(3, 'Writer'), role(4, 'Editor')],
        currentJobs: [role(1, 'Designer'), role(2, 'Senior Engineer'), role(5, 'Analyst'), role(6, 'Planner')],
    };
}

function diff(boardToken, prior, current, missing) {
    const ids = new Set([...prior.byId.keys(), ...current.byId.keys(), ...missing]);
    return [...ids].sort().map(id => {
        const before = prior.byId.get(id);
        const after = current.byId.get(id);
        const reopened = Boolean(after && missing.has(id));
        const changedFields = {};
        if (before && after) {
            for (const field of FIELDS) {
                if (JSON.stringify(before[field]) !== JSON.stringify(after[field])) {
                    changedFields[field] = { prior: before[field], current: after[field] };
                }
            }
        }
        let status;
        if (!after) status = missing.has(id) ? 'confirmed_missing' : 'provisional_missing';
        else if (!before) status = 'new';
        else status = Object.keys(changedFields).length ? 'changed' : 'unchanged';

        // An ID-only tombstone is evidence of absence, never a fabricated job record.
        const record = after ?? before ?? {
            boardToken, jobId: id, title: null, location: null, departments: [],
            updatedAt: null, absoluteUrl: null, recordSha256: null,
        };
        return { status, ...record, reopened, changedFields };
    });
}

function receipt(body) {
    return { ...body, receiptSha256: digest(body) };
}

/** No failed observation may advance a baseline or authorize a charge. */
export function unknown(reason, truncated = false) {
    return {
        summary: receipt({ status: 'unknown', reason, truncated, chargeable: false }),
        rows: [{ status: 'unknown', reason, truncated }],
        baseline: null, baselineKey: null,
    };
}

/**
 * Snapshot and demo mode never call a board or load a stored baseline.
 * @param {unknown} input
 * @param {{fetchFn?: typeof fetch, loadBaseline?: (key: string) => Promise<any>}} [options]
 */
export async function compare(input, { fetchFn = globalThis.fetch, loadBaseline = async key => null } = {}) {
    try {
        if (!object(input)) throw new Invalid('invalid_input');
        const mode = input.mode === undefined ? 'synthetic_demo' : input.mode;
        const sample = mode === 'synthetic_demo';
        const live = mode === 'authorized_board_fetch';
        requireValid(sample || live || mode === 'snapshot_diff', 'invalid_mode');
        /** @type {Record<string, any>} */
        const data = sample ? demo() : input;
        const { boardToken, maxJobs = 250, baselineKey = null } = data;
        requireValid(typeof boardToken === 'string' && TOKEN.test(boardToken), 'invalid_board_token');
        requireValid(Number.isInteger(maxJobs) && maxJobs >= 1 && maxJobs <= 250, 'invalid_max_jobs');
        if (live) requireValid(data.authorizedToAccessBoard === true, 'authorization_required');
        requireValid(!live || !('currentJobs' in data), 'unexpected_current_jobs');
        requireValid(!data.truncated && !data.previousTruncated && !data.currentTruncated, 'incomplete_snapshot', true);

        let priorData = data;
        if (baselineKey !== null) {
            requireValid(live && typeof baselineKey === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(baselineKey),
                'invalid_baseline_key');
            requireValid(!('previousJobs' in data) && !('priorMissingIds' in data), 'ambiguous_baseline');
            let saved;
            try { saved = await loadBaseline(baselineKey); }
            catch { throw new Invalid('baseline_unavailable'); }
            if (saved !== null) {
                requireValid(object(saved) && saved.boardToken === boardToken, 'board_mismatch');
                requireValid(Array.isArray(saved.previousJobs) && Array.isArray(saved.priorMissingIds)
                    && !saved.truncated, 'invalid_baseline', true);
                priorData = saved;
            }
        }
        const prior = snapshot(live && !('previousJobs' in priorData) ? [] : priorData.previousJobs, boardToken, maxJobs);
        const { priorMissingIds = [] } = priorData;
        requireValid(Array.isArray(priorMissingIds), 'invalid_missing_ids');
        requireValid(priorMissingIds.length <= maxJobs, 'job_limit_exceeded', true);
        const missing = new Set(priorMissingIds.map(jobId));
        const current = live ? await readBoard(boardToken, maxJobs, fetchFn) : snapshot(data.currentJobs, boardToken, maxJobs);
        const rows = diff(boardToken, prior, current, missing);
        const priorDigest = digest({ jobs: prior.jobs, priorMissingIds: [...missing].sort() });
        const currentDigest = digest(current.jobs);
        const comparisonId = sha256(boardToken + priorDigest + currentDigest);
        const counts = { new: 0, changed: 0, provisional_missing: 0, confirmed_missing: 0, unchanged: 0 };
        for (const row of rows) counts[row.status]++;
        const summary = receipt({
            status: 'ok', mode, boardToken, truncated: false, chargeable: !sample,
            comparisonId, priorDigest, currentDigest, counts,
            duplicateIds: { previous: prior.duplicates, current: current.duplicates },
        });
        const baseline = {
            boardToken, previousJobs: current.jobs,
            priorMissingIds: rows.filter(row => row.status === 'provisional_missing').map(row => row.jobId),
        };
        return { summary, rows, baseline, baselineKey };
    } catch (error) {
        if (error instanceof Invalid) return unknown(error.message, error.truncated);
        return unknown('comparison_failed');
    }
}
