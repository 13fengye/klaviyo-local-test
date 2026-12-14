// Recomputes has_additional_package_purchase for membership records in
// ready_records.json and pushes ONLY the changed records to Klaviyo.
//
// Why a separate script: detecting a package purchase requires walking each
// user's credit_transactions (slow, 429-prone). sync_active_memberships.js no
// longer computes the flag — it stores user_id + current_cycle_start_date per
// record (internal fields, stripped from Klaviyo payloads). This script walks
// credit_transactions per user, compares against the file's flag, pushes
// corrected records, and writes the corrected flags back so both files agree.
//
// Usage:
//   node sync/sync_package_purchase_flags.js
//   node sync/sync_package_purchase_flags.js --dry-run
//   node sync/sync_package_purchase_flags.js --dry-run --limit 20   # first 20 users only
//   node sync/sync_package_purchase_flags.js --file ready_records_backup.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// ================= Configuration =================
const BASE_URL = process.env.MT_API_ENDPOINT?.replace(/\/+$/, '');
const API_TOKEN = process.env.MT_ADMIN_TOKEN;
const MT_HEADERS = {
    Authorization: `Bearer ${API_TOKEN}`,
    Accept: 'application/vnd.api+json',
};

function argValue(flag) {
    const i = process.argv.indexOf(flag);
    return i !== -1 ? process.argv[i + 1] : null;
}
const DRY_RUN = process.argv.includes('--dry-run');
const LIMIT = parseInt(argValue('--limit'), 10) || null;
const READY_FILE = path.join(__dirname, argValue('--file') || 'ready_records.json');

const PAGE_SIZE = 100;
const PAGE_THROTTLE_MS = 300;
const PAGES_PER_COOLDOWN = 5;
const COOLDOWN_MS = 1000;
const MAX_FETCH_RETRIES = 4;
const USER_CONCURRENCY = 5;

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
            const waitMs = (waitSec + 2) * 1000;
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
        await klaviyoPost(`${KLAVIYO_BASE_URL}/data-source-record-bulk-create-jobs`, payload);
        synced += batch.length;
        console.log(`  ✅ Klaviyo upserted ${synced}/${records.length}`);
        if (i + KLAVIYO_BATCH_SIZE < records.length) {
            await new Promise((r) => setTimeout(r, 500));
        }
    }
    return synced;
}

// ================= MT API helpers =================
function canonicalizeQuery(queryPath) {
    const [pathPart, rest = ''] = queryPath.split('?');
    const normalizedPath = pathPart.replace(/\/+$/, '');
    return rest ? `${normalizedPath}?${rest}` : normalizedPath;
}

let mtThrottleUntil = 0;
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
        await waitForMtThrottle();
        try {
            const res = await fetch(url, { headers: MT_HEADERS });
            if (res.ok) return res.json();
            const detail = await res.text().catch(() => '(no response body)');

            if (res.status === 429) {
                const retryAfter = res.headers.get('retry-after');
                const match = detail.match(/Expected available in (\d+) seconds/i);
                const waitSec = retryAfter
                    ? parseInt(retryAfter, 10)
                    : (match ? parseInt(match[1], 10) : 60);
                const waitMs = (waitSec + 5) * 1000;
                mtThrottleUntil = Date.now() + waitMs;
                console.warn(`  ⏳ 429 throttled, ALL workers pausing ${waitSec + 5}s (until ${new Date(mtThrottleUntil).toLocaleTimeString()})`);
                await waitForMtThrottle();
                continue;
            }

            if (res.status >= 500 && attempt < MAX_FETCH_RETRIES) throw new Error(`HTTP ${res.status}`);
            throw new Error(`MT API [${res.status}] ${url}: ${detail.slice(0, 300)}`);
        } catch (e) {
            attempt++;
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

// ================= Usage helpers =================
function safeDate(str) {
    if (!str) return null;
    const d = new Date(typeof str === 'string' ? str.replace(' ', 'T') : str);
    return isNaN(d.getTime()) ? null : d;
}

async function fetchUserPackagePurchaseDates(userId) {
    if (!userId) return [];
    const dates = [];
    for await (const item of paginateAll(`/credit_transactions?user=${userId}&page_size=${PAGE_SIZE}`)) {
        const a = item.attributes;
        const isParent = item.relationships?.parent_credit_transaction?.data === null;
        const isPurchase = a.origination_type === 'purchase';
        if ((a.transaction_amount ?? 0) > 0 && isParent && isPurchase) dates.push(a.transaction_datetime);
    }
    return dates;
}

function hasPurchaseInCycle(purchaseDates, cycleStart, cycleEnd) {
    if (!cycleStart) return false;
    const start = cycleStart.getTime();
    const end = cycleEnd ? cycleEnd.getTime() : Infinity;
    return purchaseDates.some((dt) => {
        const t = safeDate(dt)?.getTime();
        return t != null && t >= start && t <= end;
    });
}

// ================= Main =================
async function main() {
    if (!fs.existsSync(READY_FILE)) throw new Error(`${READY_FILE} not found — run sync_active_memberships.js first`);
    const records = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'));
    if (!Array.isArray(records)) throw new Error(`${READY_FILE} is not a JSON array`);

    const userIds = [...new Set(records.map((r) => r.user_id).filter(Boolean))];
    const missingMeta = records.length - records.filter((r) => r.user_id).length;
    if (missingMeta > 0) {
        console.warn(`⚠️ ${missingMeta} record(s) missing user_id (older file?) — re-run sync_active_memberships.js to cover them`);
    }
    let walkUsers = userIds;
    if (LIMIT) {
        walkUsers = userIds.slice(0, LIMIT);
        console.log(`[limit] Walking first ${LIMIT} of ${userIds.length} user(s)`);
    }

    console.log(`🚀 Walking credit_transactions for ${walkUsers.length} user(s), ${USER_CONCURRENCY} worker(s)`);
    const purchaseDatesByUser = new Map();
    const queue = [...walkUsers];
    let done = 0;
    let failed = 0;
    const startedAt = Date.now();
    await Promise.all(
        Array.from({ length: Math.min(USER_CONCURRENCY, queue.length) }, async () => {
            while (queue.length > 0) {
                const uid = queue.shift();
                try {
                    purchaseDatesByUser.set(uid, await fetchUserPackagePurchaseDates(uid));
                } catch (e) {
                    failed++;
                    console.warn(`  ⚠️ Credit transactions fetch failed for User ${uid}: ${e.message} (their records are left untouched)`);
                }
                done++;
                if (done % 50 === 0 || done === walkUsers.length) {
                    const elapsed = (Date.now() - startedAt) / 1000;
                    const rate = elapsed > 0 ? (done / elapsed).toFixed(1) : '?';
                    const remaining = elapsed > 0
                        ? Math.round((walkUsers.length - done) / parseFloat(rate))
                        : '?';
                    process.stdout.write(`  [progress] ${done}/${walkUsers.length} (${(done / walkUsers.length * 100).toFixed(1)}%) ok=${purchaseDatesByUser.size} fail=${failed} ${rate}u/s ETA=${remaining}s\n`);
                }
            }
        })
    );
    const totalElapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    console.log(`✅ Walk done: ${purchaseDatesByUser.size} ok, ${failed} fail in ${totalElapsed}s`);

    // Compare computed flag vs file flag; collect only the changed records.
    const changed = [];
    let checked = 0;
    let skipped = 0;
    for (const rec of records) {
        const dates = purchaseDatesByUser.get(rec.user_id);
        // No walk data (failed/out-of-limit user) or no cycle start → cannot
        // judge reliably, leave the record untouched.
        if (!dates || !rec.current_cycle_start_date) { skipped++; continue; }
        checked++;
        const hasPkg = hasPurchaseInCycle(dates, safeDate(rec.current_cycle_start_date), safeDate(rec.current_cycle_end_date));
        if (hasPkg !== rec.has_additional_package_purchase) {
            changed.push({ ...rec, has_additional_package_purchase: hasPkg });
        }
    }
    const toTrue = changed.filter((r) => r.has_additional_package_purchase).length;
    const toFalse = changed.length - toTrue;
    console.log(`\n✅ Checked ${checked} record(s): ${toTrue} flag→true, ${toFalse} flag→false, ${checked - changed.length} unchanged, ${skipped} skipped (no data)`);

    if (DRY_RUN) {
        console.log('⏭️  --dry-run: nothing written or pushed');
        return;
    }

    // Write corrected flags back so the file matches Klaviyo.
    if (changed.length > 0) {
        const updatedById = new Map(changed.map((r) => [r.id, r]));
        const merged = records.map((r) => updatedById.get(r.id) || r);
        fs.writeFileSync(READY_FILE, JSON.stringify(merged, null, 2), 'utf-8');
        console.log(`📝 Updated ${changed.length} flag(s) in ${READY_FILE}`);
    }

    const synced = await syncToKlaviyo(changed);

    console.log('\n================ Summary ================');
    console.log(`Records in file      : ${records.length}`);
    console.log(`Users walked         : ${purchaseDatesByUser.size} ok / ${walkUsers.length - purchaseDatesByUser.size} failed`);
    console.log(`Records checked      : ${checked}`);
    console.log(`Records skipped      : ${skipped}`);
    console.log(`Flag → true          : ${toTrue}`);
    console.log(`Flag → false         : ${toFalse}`);
    console.log(`Klaviyo upserted     : ${synced}`);
    console.log(`Ready file           : ${READY_FILE}`);
    console.log('==========================================');
}

main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
