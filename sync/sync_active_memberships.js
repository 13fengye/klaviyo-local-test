import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

// ================= Configuration =================
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '..', '.env') });

const BASE_URL = process.env.MT_API_ENDPOINT?.replace(/\/+$/, '');
const API_TOKEN = process.env.MT_ADMIN_TOKEN;
const MT_HEADERS = {
    Authorization: `Bearer ${API_TOKEN}`,
    Accept: 'application/vnd.api+json',
};

const CSV_CANDIDATES = ['report-membership-details.csv', 'report-customers-details.csv'];
const MAP_FILE = path.join(__dirname, 'customer_map.json');
const PACKAGE_MAP_FILE = path.join(__dirname, 'package_customer_map.json');
const EMAIL_CACHE_FILE = path.join(__dirname, 'user_email_cache.json');
const READY_FILE = path.join(__dirname, 'ready_records.json');
const FAILED_FILE = path.join(__dirname, 'failed_records.json');

const PAGE_SIZE = 200;           // MT API per_page hard limit
const PAGE_THROTTLE_MS = 200;
const PAGES_PER_COOLDOWN = 5;    // pause every N pages to stay under rate limits
const COOLDOWN_MS = 1000;        // cooldown length after N pages
const MAX_FETCH_RETRIES = 4;     // network / 5xx retries with backoff
const USER_CONCURRENCY = 10;     // Stage 2: how many users to fetch in parallel
const COMMITMENT_INTERVALS = new Set(['DY', 'WK', 'MO', 'YR']);
const SESSION_NAME_RE = /(\d+)\s*(?:Session?|Class(?:es)?)/i;
const NOW_MS = Date.now();       // Fixed "now" for consistency within a single run

// ================= Klaviyo sync =================
const KLAVIYO_API_KEY = process.env.KLAVIYO_PRIVATE_API_KEY;
const KLAVIYO_DATA_SOURCE_ID = process.env.KLAVIYO_DATA_SOURCE_ID || '01K1G5JPFAVHJ5BP1SWEEE82RH';
const KLAVIYO_BASE_URL = 'https://a.klaviyo.com/api';
const KLAVIYO_REVISION = '2026-07-15';
const KLAVIYO_BATCH_SIZE = 500;
const KLAVIYO_HEADERS = {
    accept: 'application/vnd.api+json',
    revision: KLAVIYO_REVISION,
    'content-type': 'application/vnd.api+json',
    Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
};

// Convert local ready records into Klaviyo data-source-record shape:
// object_record carries the custom-object fields; relationships.email links
// the record to the profile by email. Internal meta fields (user_id,
// current_cycle_start_date, user_email) are stripped out — they live only in
// ready_records.json for sync_package_purchase_flags.js to consume.
function buildKlaviyoRecords(readyRecords) {
    return readyRecords.map(({ user_email, user_id, current_cycle_start_date, ...object_record }) => ({
        type: 'data-source-record',
        attributes: {
            record: {
                object_record,
                relationships: {
                    email: [{ id: user_email, email: user_email }],
                },
            },
        },
    }));
}

// POST to Klaviyo with 429 backoff. On 429 it reads "Expected available in
// N seconds" (or Retry-After header) and waits that long + buffer before
// retrying. Other errors are thrown immediately.
async function klaviyoPost(url, payload) {
    const max429Retries = 10;
    let attempt = 0;
    while (true) {
        const res = await fetch(url, {
            method: 'POST',
            headers: KLAVIYO_HEADERS,
            body: JSON.stringify(payload),
        });
        if (res.ok) return res;
        const body = await res.text().catch(() => '');
        if (res.status === 429 && attempt < max429Retries) {
            const retryAfter = res.headers.get('retry-after');
            const match = body.match(/Expected available in (\d+) seconds/i);
            const waitSec = retryAfter
                ? parseInt(retryAfter, 10)
                : (match ? parseInt(match[1], 10) : 10);
            const waitMs = (waitSec + 2) * 1000;  // +2s buffer
            attempt++;
            console.warn(`  ⏳ Klaviyo 429 throttled, waiting ${waitSec + 2}s before retry (attempt ${attempt}/${max429Retries})`);
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
        }
        throw new Error(`Klaviyo bulk-create [${res.status}]: ${body.slice(0, 400)}`);
    }
}

async function syncToKlaviyo(readyRecords) {
    if (!KLAVIYO_API_KEY) {
        console.warn('  ⚠️ KLAVIYO_PRIVATE_API_KEY not set, skipping Klaviyo sync');
        return 0;
    }
    if (readyRecords.length === 0) return 0;

    const records = buildKlaviyoRecords(readyRecords);
    let synced = 0;
    for (let i = 0; i < records.length; i += KLAVIYO_BATCH_SIZE) {
        const batch = records.slice(i, i + KLAVIYO_BATCH_SIZE);
        const payload = {
            data: {
                type: 'data-source-record-bulk-create-job',
                attributes: { 'data-source-records': { data: batch } },
                relationships: {
                    'data-source': { data: { type: 'data-source', id: KLAVIYO_DATA_SOURCE_ID } },
                },
            },
        };
        const res = await klaviyoPost(`${KLAVIYO_BASE_URL}/data-source-record-bulk-create-jobs`, payload);
        // klaviyoPost throws on non-429 errors; reaching here means success.
        synced += batch.length;
        console.log(`  ✅ Klaviyo upserted ${synced}/${records.length}`);
        if (i + KLAVIYO_BATCH_SIZE < records.length) {
            await new Promise((r) => setTimeout(r, 500));
        }
    }
    return synced;
}

// ================= MT API helpers =================
// Strip trailing slashes from the path segment: production MT treats
// /resource/ and /resource as different routes (404), sandbox is lenient.
function canonicalizeQuery(queryPath) {
    const [pathPart, rest = ''] = queryPath.split('?');
    const normalizedPath = pathPart.replace(/\/+$/, '');
    return rest ? `${normalizedPath}?${rest}` : normalizedPath;
}

// Global throttle: when ANY worker gets a 429, all MT fetches pause until
// this timestamp. Prevents an avalanche of parallel retries from keeping
// the rate-limit window permanently open (which makes MT's penalty grow
// exponentially: 2s → 8s → 16s → 32s → ...).
let mtThrottleUntil = 0;

// Lightweight runtime metrics. These help identify whether time is spent
// waiting on MT rate limits or processing a large number of API pages.
const mtMetrics = {
    requests: 0,
    successfulRequests: 0,
    retries: 0,
    throttles: 0,
    throttleWaitMs: 0,
    successfulRequestTimeMs: 0,
    emailCacheHits: 0,
    emailLookups: 0,
};

async function waitForMtThrottle() {
    const now = Date.now();
    if (now < mtThrottleUntil) {
        await new Promise((r) => setTimeout(r, mtThrottleUntil - now));
    }
}

async function mtFetch(queryPath) {
    const url = `${BASE_URL}${canonicalizeQuery(queryPath)}`;
    let attempt = 0;
    while (true) {
        // Respect any active global throttle before sending
        await waitForMtThrottle();
        try {
            const requestStartedAt = Date.now();
            mtMetrics.requests++;

            const res = await fetch(url, { headers: MT_HEADERS });
            if (res.ok) {
                mtMetrics.successfulRequests++;
                mtMetrics.successfulRequestTimeMs += Date.now() - requestStartedAt;
                return res.json();
            }
            const detail = await res.text().catch(() => '(no response body)');

            // 429 throttled — wait the hinted duration and retry.
            // Does NOT consume MAX_FETCH_RETRIES budget. Sets the global
            // throttle so all concurrent workers pause together.
            if (res.status === 429) {
                mtMetrics.throttles++;
                const retryAfter = res.headers.get('retry-after');
                const match = detail.match(/Expected available in (\d+) seconds/i);
                const waitSec = retryAfter
                    ? parseInt(retryAfter, 10)
                    : (match ? parseInt(match[1], 10) : 60);
                const waitMs = (waitSec + 5) * 1000;  // +5s buffer
                mtThrottleUntil = Date.now() + waitMs;
                mtMetrics.throttleWaitMs += waitMs;
                console.warn(`  ⏳ 429 throttled, ALL workers pausing ${waitSec + 5}s (until ${new Date(mtThrottleUntil).toLocaleTimeString()}) — ${url}`);
                await waitForMtThrottle();
                continue;
            }

            // 5xx are transient → retry; other 4xx are client errors → fail fast
            if (res.status >= 500 && attempt < MAX_FETCH_RETRIES) throw new Error(`HTTP ${res.status}`);
            throw new Error(`MT API [${res.status}] ${url}: ${detail.slice(0, 300)}`);
        } catch (e) {
            attempt++;
            mtMetrics.retries++;
            if (attempt > MAX_FETCH_RETRIES) throw e;
            const wait = 2 ** attempt * 500;
            console.warn(`  ⚠️ fetch failed (${e.message}), retrying in ${wait}ms (attempt ${attempt}/${MAX_FETCH_RETRIES})`);
            await new Promise((r) => setTimeout(r, wait));
        }
    }
}

async function* paginateAll(baseQuery) {
    let page = 1;
    let totalPages = 1;
    do {
        const sep = baseQuery.includes('?') ? '&' : '?';
        const json = await mtFetch(`${baseQuery}${sep}page=${page}`);
        totalPages = json.meta?.pagination?.pages ?? totalPages;
        for (const item of json.data || []) yield item;
        page++;
        if (page <= totalPages) {
            await new Promise((r) => setTimeout(r, PAGE_THROTTLE_MS));
            if (page % PAGES_PER_COOLDOWN === 0) {
                console.log(`  [paginate] Cooling down ${COOLDOWN_MS}ms after page ${page - 1}/${totalPages}`);
                await new Promise((r) => setTimeout(r, COOLDOWN_MS));
            }
        }
    } while (page <= totalPages);
}

// ================= CSV → email map =================
function parseCsvLine(line) {
    const values = [];
    let current = '';
    let inQuotes = false;
    for (const char of line) {
        if (char === '"') inQuotes = !inQuotes;
        else if (char === ',' && !inQuotes) { values.push(current.trim().replace(/^"|"$/g, '')); current = ''; }
        else current += char;
    }
    values.push(current.trim().replace(/^"|"$/g, ''));
    return values;
}

async function loadOrGenerateCustomerMap() {
    // Prefer a fresh CSV export over the cached map, so newly exported users
    // make it into the email cache. Column names differ between reports:
    // "Customer Email" (membership report) vs "Email" (customers report).
    for (const name of CSV_CANDIDATES) {
        const file = path.join(__dirname, name);
        if (!fs.existsSync(file)) continue;

        console.log(`[init] Parsing customer map from ${name}`);
        const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf-8' }), crlfDelay: Infinity });
        const map = {};
        let idIdx = -1, emailIdx = -1;

        for await (const line of rl) {
            if (!line.trim()) continue;
            const cols = parseCsvLine(line);
            if (idIdx === -1) {
                idIdx = cols.indexOf('Customer ID');
                emailIdx = cols.indexOf('Customer Email') !== -1
                    ? cols.indexOf('Customer Email')
                    : cols.indexOf('Email');
                if (idIdx === -1 || emailIdx === -1) {
                    console.warn(`[init] ${name} has no Customer ID / Email column, skipping`);
                    break;
                }
                continue;
            }
            const id = cols[idIdx]?.trim();
            const email = cols[emailIdx]?.trim().toLowerCase();
            if (id && email?.includes('@')) map[id] = email;
        }

        if (Object.keys(map).length === 0) continue;

        fs.writeFileSync(MAP_FILE, JSON.stringify(map, null, 2), 'utf-8');
        console.log(`[init] ${Object.keys(map).length} user(s) parsed from ${name} → ${path.basename(MAP_FILE)}`);
        return map;
    }

    if (fs.existsSync(MAP_FILE)) {
        console.log(`[init] No CSV found, loading cached map: ${path.basename(MAP_FILE)}`);
        return JSON.parse(fs.readFileSync(MAP_FILE, 'utf-8'));
    }

    throw new Error(`no customer CSV found (${CSV_CANDIDATES.join(', ')}) and no ${path.basename(MAP_FILE)}`);
}

// ================= userId → email cache =================
// `include=current_membership_transaction.user` made every memberships page
// much heavier (MT joins the user resource per transaction). Instead we read
// user ids from the JSON:API relationship linkage (returned even without
// include) and resolve emails from a persistent cache, only calling
// /users/{id} for users we have never seen.
function loadEmailCache() {
    const cache = new Map();
    // Later files override earlier ones; the dedicated cache wins.
    for (const file of [PACKAGE_MAP_FILE, MAP_FILE, EMAIL_CACHE_FILE]) {
        if (!fs.existsSync(file)) continue;
        try {
            const obj = JSON.parse(fs.readFileSync(file, 'utf-8'));
            let added = 0;
            for (const [id, email] of Object.entries(obj)) {
                if (typeof email !== 'string' || !email.includes('@')) continue;
                cache.set(id, email.trim().toLowerCase());
                added++;
            }
            console.log(`[email-cache] seeded ${added} user(s) from ${path.basename(file)}`);
        } catch (e) {
            console.warn(`[email-cache] failed to read ${file}: ${e.message}`);
        }
    }
    return cache;
}

const emailCache = loadEmailCache();
const emailInflight = new Map();

function saveEmailCache() {
    fs.writeFileSync(EMAIL_CACHE_FILE, JSON.stringify(Object.fromEntries(emailCache), null, 2), 'utf-8');
}

// Deduplicate concurrent lookups of the same user; evict failures so a later
// batch can retry them.
async function fetchUserEmail(userId) {
    if (!userId) return '';
    if (!emailInflight.has(userId)) {
        const pending = mtFetch(`/users/${userId}`)
            .then((json) => (json.data?.attributes?.email || '').trim().toLowerCase())
            .catch((error) => {
                emailInflight.delete(userId);
                throw error;
            });
        emailInflight.set(userId, pending);
    }
    return emailInflight.get(userId);
}

// ================= Date & usage helpers =================
function safeDate(str) {
    if (!str) return null;
    const d = new Date(typeof str === 'string' ? str.replace(' ', 'T') : str);
    return isNaN(d.getTime()) ? null : d;
}

function computeCommitmentExpiry(attrs) {
    const { commitment_length: length, payment_interval: interval, start_date: start } = attrs;
    if (!(length > 0) || !COMMITMENT_INTERVALS.has(interval)) return null;
    const date = safeDate(start);
    if (!date) return null;

    if (interval === 'DY' || interval === 'WK') {
        const days = length * (interval === 'WK' ? 7 : 1);
        date.setUTCDate(date.getUTCDate() + days);
    } else {
        const originalDay = date.getUTCDate();
        const months = length * (interval === 'YR' ? 12 : 1);
        date.setUTCDate(1);
        date.setUTCMonth(date.getUTCMonth() + months);
        const lastDay = new Date(date.getTime());
        lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
        date.setUTCDate(Math.min(originalDay, lastDay.getUTCDate()));
    }
    return date.toISOString().replace(/\.000Z$/, 'Z');
}

function computeSessionUsage(attrs, tx) {
    const used = tx.usage_count ?? 0;
    const remainingRaw = tx.remaining_usage_count;
    let total;
    if (remainingRaw != null) total = used + remainingRaw;
    else if (attrs.usage_interval_limit != null) total = attrs.usage_interval_limit;
    else {
        const m = (attrs.membership_name || '').match(SESSION_NAME_RE);
        total = m ? parseInt(m[1], 10) : 31;
    }
    return {
        total,
        remaining: Math.max(0, total - used),
        pct: total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0,
    };
}

// Compute expiry_date: prefer commitment end (if still in future);
// fall back to the current cycle end returned by MT.
function resolveExpiryDate(attrs) {
    const computed = computeCommitmentExpiry(attrs);
    if (computed && new Date(computed).getTime() > NOW_MS) return computed;
    return attrs.next_charge_date
        ?? attrs.payment_interval_end_date
        ?? null;
}

// ================= Main pipeline =================
// Two-phase design:
//   Phase 1: fetch ALL memberships from MT (in 5-page batches to stay under
//            rate limits), resolve emails from the userId → email cache
//            (MT /users/{id} only on cache miss), serialize, and write the
//            full result to ready_records.json / failed_records.json.
//            has_additional_package_purchase is NOT computed here (the
//            per-user credit_transactions walk is slow and 429-prone); it is
//            carried over from the previous run and corrected by
//            sync_package_purchase_flags.js.
//   Phase 2: read ready_records.json back and sync to Klaviyo in batches of
//            KLAVIYO_BATCH_SIZE, with 429 backoff.
// Decoupling the two means MT throttling and Klaviyo throttling don't
// interfere, and a sync failure leaves the data safely on disk.
// Pass --sync-only to skip Phase 1 and re-sync from the existing file.
async function fetchAndSyncActiveMemberships() {
    const syncOnly = process.argv.includes('--sync-only');
    const fetchOnly = process.argv.includes('--fetch-only');
    // Emails come from the persistent userId → email cache; the CSV map is an
    // extra seed source and is optional (a missing CSV is not fatal).
    let customerMap = {};
    if (!syncOnly) {
        try {
            customerMap = await loadOrGenerateCustomerMap();
        } catch (e) {
            console.warn(`[init] CSV email map unavailable (${e.message}); relying on ${path.basename(EMAIL_CACHE_FILE)}`);
        }
        let seeded = 0;
        for (const [id, email] of Object.entries(customerMap)) {
            if (typeof email !== 'string' || !email.includes('@') || emailCache.has(id)) continue;
            emailCache.set(id, email.trim().toLowerCase());
            seeded++;
        }
        if (seeded > 0) {
            saveEmailCache();
            console.log(`[email-cache] +${seeded} new user(s) from CSV → ${path.basename(EMAIL_CACHE_FILE)} (total ${emailCache.size})`);
        } else {
            console.log(`[email-cache] no new user(s) from CSV (total ${emailCache.size})`);
        }
    }
    // Drop `.user` from include: it makes every page far heavier. User ids come
    // from relationship linkage and emails from the persistent cache below.
    const listBase = `/membership_instances?page_size=${PAGE_SIZE}&status=active&include=current_membership_transaction`;

    // Accumulators across all batches (Phase 1)
    const allReadyRecords = [];
    const allFailedRecords = [];
    const allSkipped = [];
    const unresolvedUserIds = new Set();
    let totalMemberships = 0;
    let totalPages = 1;
    let batchIndex = 0;

    // Carry over previous run's flags so records keep their last known value
    // until sync_package_purchase_flags.js recomputes them from MT.
    const previousFlags = new Map();
    try {
        const prev = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'));
        if (Array.isArray(prev)) {
            for (const r of prev) {
                if (r?.id) previousFlags.set(r.id, r.has_additional_package_purchase === true);
            }
        }
        if (previousFlags.size > 0) console.log(`[init] Carried over ${previousFlags.size} previous flag(s) from ${path.basename(READY_FILE)}`);
    } catch { /* first run, no previous file */ }

    let page = 1;

    // ===== Phase 1: fetch + process ALL data, then write to disk =====
    if (!syncOnly) {
        console.log('\n🚀 Phase 1: Fetch all memberships + serialize → ready_records.json');
        while (page <= totalPages) {
            batchIndex++;
            // First page of the batch is fetched before we know totalPages, so
            // clamp the batch end after the first page responds.
            let batchEndPage = Math.min(page + PAGES_PER_COOLDOWN - 1, totalPages);

            console.log(`\n🚀 Batch ${batchIndex}: pages ${page}-${batchEndPage}${totalPages > 1 ? ` of ${totalPages}` : ''}`);

            // --- 1. Fetch this batch's membership pages ---
            const batchMemberships = [];
            const includedTxById = new Map();
            for (let p = page; p <= batchEndPage; p++) {
                const url = `${listBase}&page=${p}`;
                process.stdout.write(`  [fetch] Page ${p}/${totalPages} → ... `);
                const t0 = Date.now();
                const json = await mtFetch(url);
                // totalPages is only known after the first response
                if (p === page) {
                    totalPages = json.meta?.pagination?.pages ?? totalPages;
                    batchEndPage = Math.min(page + PAGES_PER_COOLDOWN - 1, totalPages);
                }
                const count = json.data?.length ?? 0;
                const includedCount = (json.included || []).filter((i) => i.type === 'membership_transactions').length;
                process.stdout.write(`OK (${count} memberships + ${includedCount} tx, ${Date.now() - t0}ms)\n`);
                for (const m of json.data || []) batchMemberships.push(m);
                for (const inc of json.included || []) {
                    if (inc.type === 'membership_transactions') includedTxById.set(inc.id, inc);
                }
                if (p < batchEndPage) await new Promise((r) => setTimeout(r, PAGE_THROTTLE_MS));
            }
            totalMemberships += batchMemberships.length;

            // --- 2. Resolve user ids, then emails from the cache ---
            const resolvedItems = batchMemberships.map((item) => {
                const txId = item.relationships?.current_membership_transaction?.data?.id;
                const txResource = includedTxById.get(txId);
                const userId = txResource?.relationships?.user?.data?.id
                    ?? item.relationships?.user?.data?.id;
                return { item, txResource, userId };
            });
            const noUserId = resolvedItems.filter((r) => !r.userId).length;
            if (noUserId > 0) {
                console.warn(`  ⚠️ ${noUserId} membership(s) have no user id in relationship linkage`);
            }

            const batchUserIds = [...new Set(resolvedItems.map((r) => r.userId).filter(Boolean))];
            // Skip users already known to be unresolvable so we don't re-hit
            // /users/{id} for deleted/unknown users on every batch.
            const cacheMissIds = batchUserIds.filter((uid) => !emailCache.has(uid) && !unresolvedUserIds.has(uid));
            mtMetrics.emailCacheHits += batchUserIds.length - cacheMissIds.length;
            if (cacheMissIds.length > 0) {
                console.log(`  [email] ${cacheMissIds.length}/${batchUserIds.length} user(s) not cached, fetching /users/{id}`);
                const missQueue = [...cacheMissIds];
                await Promise.all(
                    Array.from({ length: Math.min(USER_CONCURRENCY, missQueue.length) }, async () => {
                        while (missQueue.length > 0) {
                            const uid = missQueue.shift();
                            try {
                                const email = await fetchUserEmail(uid);
                                if (email) {
                                    emailCache.set(uid, email);
                                    mtMetrics.emailLookups++;
                                } else {
                                    unresolvedUserIds.add(uid);
                                }
                            } catch (e) {
                                unresolvedUserIds.add(uid);
                                console.warn(`  ⚠️ /users/${uid} failed: ${e.message}`);
                            }
                        }
                    })
                );
            }

            // --- 3. Serialize this batch ---
            const batchReady = [];
            for (const { item, txResource, userId } of resolvedItems) {
                const tx = txResource?.attributes || {};
                // Email comes from the persistent userId → email cache.
                const email = userId ? (emailCache.get(userId) || '') : '';
                const attrs = item.attributes;

                if (!email || !email.includes('@')) {
                    allFailedRecords.push({
                        reason: 'email_not_matched',
                        user_id: userId,
                        membership_instance_id: item.id,
                        membership_name: attrs.membership_name,
                    });
                    continue;
                }

                const cycleStartRaw = tx.payment_interval_start_date || attrs.payment_interval_start_date;
                const cycleEndRaw = tx.payment_interval_end_date || attrs.payment_interval_end_date;
                const usage = computeSessionUsage(attrs, tx);
                const expiryDate = resolveExpiryDate(attrs);

                // Skip expired memberships; remaining===0 is kept.
                const expired = expiryDate ? new Date(expiryDate).getTime() <= NOW_MS : false;
                if (expired) {
                    allSkipped.push({ id: item.id, reason: 'expired', expiry_date: expiryDate });
                    continue;
                }

                const commitmentLength = attrs.commitment_length ?? 0;
                const renewalCount = attrs.renewal_count ?? 0;
                const isRollingContract = commitmentLength === 0 || renewalCount > commitmentLength;

                batchReady.push({
                    user_email: email,
                    user_id: userId,
                    id: item.id,
                    name: attrs.membership_name,
                    start_date: attrs.start_date || attrs.calculated_start_datetime,
                    expiry_date: expiryDate,
                    is_expired: false,
                    membership_status: attrs.status,
                    type: 'membership',
                    current_cycle_end_date: cycleEndRaw || null,
                    // Internal metadata for sync_package_purchase_flags.js; stripped from Klaviyo payloads.
                    current_cycle_start_date: cycleStartRaw || null,
                    session_usage_percentage: usage.pct,
                    session_remaining: usage.remaining,
                    total_sessions_included: usage.total,
                    // Last known value from previous run; recomputed by sync_package_purchase_flags.js
                    has_additional_package_purchase: previousFlags.get(item.id) ?? false,
                    is_rolling_contract: isRollingContract,
                });
            }
            allReadyRecords.push(...batchReady);

            console.log(`  ✅ Batch ${batchIndex} done: ${batchMemberships.length} memberships → ${batchReady.length} ready (total ${allReadyRecords.length})`);

            // Persist the email cache after every batch so crashes don't lose
            // the /users/{id} lookups already paid for.
            saveEmailCache();

            page = batchEndPage + 1;

            // Cooldown before the next batch (skip on the last one)
            if (page <= totalPages) {
                console.log(`  ⏳ Cooling down ${COOLDOWN_MS}ms before next batch ...`);
                await new Promise((r) => setTimeout(r, COOLDOWN_MS));
            }
        }

        // Persist the full result once, after all batches are processed
        fs.writeFileSync(READY_FILE, JSON.stringify(allReadyRecords, null, 2), 'utf-8');
        fs.writeFileSync(FAILED_FILE, JSON.stringify(allFailedRecords, null, 2), 'utf-8');
        console.log(`\n  ✅ Phase 1 complete: ${allReadyRecords.length} ready → ${READY_FILE}`);
        console.log(`  ✅ failed: ${allFailedRecords.length} → ${FAILED_FILE}`);
    } else {
        console.log('\n🚀 --sync-only: skipping Phase 1, will sync from existing ready_records.json');
    }

    // ===== Phase 2: read ready_records.json and sync to Klaviyo in batches =====
    let klaviyoSynced = 0;
    if (fetchOnly) {
        console.log('\n⏭️  --fetch-only: skipping Klaviyo sync (data stays in ready_records.json)');
    } else {
        console.log('\n🚀 Phase 2: Sync to Klaviyo');
        try {
            const recordsToSync = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'));
            if (!Array.isArray(recordsToSync)) throw new Error(`${READY_FILE} is not a JSON array`);
            console.log(`  ${recordsToSync.length} record(s) to sync from ${READY_FILE}`);
            klaviyoSynced = await syncToKlaviyo(recordsToSync);
        } catch (err) {
            console.error('  ❌ Klaviyo sync failed:', err.message);
        }
    }

    // --- Final summary ---
    const unmatched = allFailedRecords.filter((f) => f.reason === 'email_not_matched').length;
    const skippedExpired = allSkipped.filter((s) => s.reason === 'expired').length;

    console.log('\n================ Summary ================');
    if (!syncOnly) {
        console.log(`MT active total       : ${totalMemberships}`);
        console.log(`Batches processed     : ${batchIndex}`);
        console.log(`Matched emails        : ${allReadyRecords.length}`);
        console.log(`Unmatched emails      : ${unmatched}`);
        console.log(`Skipped (expired)     : ${skippedExpired}`);
    }
    if (!fetchOnly) console.log(`Klaviyo upserted      : ${klaviyoSynced}`);
    console.log(`Klaviyo ready file    : ${READY_FILE}`);
    console.log(`Failed records file   : ${FAILED_FILE}`);
    console.log(`Email cache file      : ${EMAIL_CACHE_FILE}`);
    console.log('=============== MT API Metrics ===============');
    console.log(`MT requests           : ${mtMetrics.requests}`);
    console.log(`MT successful         : ${mtMetrics.successfulRequests}`);
    console.log(`MT retries            : ${mtMetrics.retries}`);
    console.log(`MT 429 events         : ${mtMetrics.throttles}`);
    console.log(`MT 429 wait           : ${(mtMetrics.throttleWaitMs / 1000).toFixed(1)}s`);
    console.log(
        `MT avg successful req : ${mtMetrics.successfulRequests
            ? (mtMetrics.successfulRequestTimeMs / mtMetrics.successfulRequests).toFixed(0)
            : 0
        }ms`
    );
    console.log(`Email cache hits      : ${mtMetrics.emailCacheHits}`);
    console.log(`Email lookups (/users): ${mtMetrics.emailLookups}`);
    console.log(`Unresolved users      : ${unresolvedUserIds.size}`);
    console.log(`Email cache size      : ${emailCache.size}`);
    console.log('==============================================');
}

fetchAndSyncActiveMemberships().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
