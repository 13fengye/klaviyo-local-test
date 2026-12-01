// update_package_purchase_flag.js
//
// Take the records flagged has_additional_package_purchase=true from a ready
// records file, re-fetch each membership from MT for the latest data, then
// upsert ONLY those records to Klaviyo. Every other record is left untouched.
//
// Usage:
//   node sync/update_package_purchase_flag.js --file ready_records_backup.json --dry-run
//   node sync/update_package_purchase_flag.js --file ready_records_backup.json
//   node sync/update_package_purchase_flag.js --file ready_records_backup.json --limit 5
//
// Flags:
//   --file <name>   source json (default: ready_records.json)
//   --dry-run       print what would be pushed, no MT/Klaviyo writes
//   --limit <n>     only process the first n matched records

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// ---------------- Config ----------------
const FILE_ARG_IDX = process.argv.indexOf('--file');
const READY_FILE = path.join(
    __dirname,
    FILE_ARG_IDX >= 0 ? process.argv[FILE_ARG_IDX + 1] : 'ready_records.json',
);
const LIMIT_ARG_IDX = process.argv.indexOf('--limit');
const LIMIT = LIMIT_ARG_IDX >= 0 ? parseInt(process.argv[LIMIT_ARG_IDX + 1], 10) : 0;
const DRY_RUN = process.argv.includes('--dry-run');

const KLAVIYO_API_KEY = process.env.KLAVIYO_PRIVATE_API_KEY;
const KLAVIYO_DATA_SOURCE_ID =
    process.env.KLAVIYO_DATA_SOURCE_ID || '01K1G5JPFAVHJ5BP1SWEEE82RH';
const KLAVIYO_BASE_URL = process.env.KLAVIYO_BASE_URL || 'https://a.klaviyo.com/api';
const KLAVIYO_REVISION = '2026-07-15';
const KLAVIYO_BATCH_SIZE = 500;
const KLAVIYO_HEADERS = {
    accept: 'application/vnd.api+json',
    revision: KLAVIYO_REVISION,
    'content-type': 'application/vnd.api+json',
    Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
};

const MT_BASE_URL = process.env.MT_API_ENDPOINT?.replace(/\/+$/, '');
const MT_TOKEN = process.env.MT_ADMIN_TOKEN;
const MT_HEADERS = {
    Authorization: `Bearer ${MT_TOKEN}`,
    Accept: 'application/vnd.api+json',
};

const MT_CONCURRENCY = 5;         // membership fetches in parallel
const MT_MAX_RETRIES = 4;         // network / 5xx retries
const NOW_MS = Date.now();
const COMMITMENT_INTERVALS = new Set(['DY', 'WK', 'MO', 'YR']);
const SESSION_NAME_RE = /(\d+)\s*(?:Session?|Class(?:es)?)/i;

// ---------------- Klaviyo helpers (same shape as sync_active_memberships.js) ----------------
function buildKlaviyoRecords(readyRecords) {
    return readyRecords.map(({ user_email, ...object_record }) => ({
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

// ---------------- MT helpers ----------------
let mtThrottleUntil = 0;
async function waitForMtThrottle() {
    const now = Date.now();
    if (now < mtThrottleUntil) {
        await new Promise((r) => setTimeout(r, mtThrottleUntil - now));
    }
}

async function mtFetch(queryPath) {
    const url = `${MT_BASE_URL}${queryPath}`;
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
                console.warn(`  ⏳ MT 429, ALL workers pausing ${waitSec + 5}s — ${url}`);
                await waitForMtThrottle();
                continue;
            }

            if (res.status >= 500 && attempt < MT_MAX_RETRIES) throw new Error(`HTTP ${res.status}`);
            throw new Error(`MT API [${res.status}] ${url}: ${detail.slice(0, 300)}`);
        } catch (e) {
            attempt++;
            if (attempt > MT_MAX_RETRIES) throw e;
            const wait = 2 ** attempt * 500;
            console.warn(`  ⚠️ MT fetch failed (${e.message}), retrying in ${wait}ms (attempt ${attempt}/${MT_MAX_RETRIES})`);
            await new Promise((r) => setTimeout(r, wait));
        }
    }
}

// ---------------- Date & usage helpers (mirrors sync_active_memberships.js) ----------------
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

function resolveExpiryDate(attrs) {
    const computed = computeCommitmentExpiry(attrs);
    if (computed && new Date(computed).getTime() > NOW_MS) return computed;
    return attrs.next_charge_date
        ?? attrs.payment_interval_end_date
        ?? null;
}

// Fetch one membership instance with its current transaction + user.
async function fetchMembership(id) {
    const json = await mtFetch(`/membership_instances/${id}?include=current_membership_transaction.user`);
    const item = json.data;
    if (!item) throw new Error(`membership ${id} not found`);

    const included = json.included || [];
    const txId = item.relationships?.current_membership_transaction?.data?.id;
    const txResource = included.find((i) => i.type === 'membership_transactions' && i.id === txId);
    const userId = txResource?.relationships?.user?.data?.id
        ?? item.relationships?.user?.data?.id;
    const userResource = included.find((i) => i.type === 'users' && i.id === userId);

    return {
        item,
        tx: txResource?.attributes || {},
        userId,
        userEmail: (userResource?.attributes?.email || '').trim().toLowerCase(),
    };
}

// Serialize latest MT data into a Klaviyo-ready record. Returns null if the
// membership is now expired (expired records are not pushed).
function buildLatestRecord({ item, tx, userId, userEmail }, fallbackEmail) {
    const attrs = item.attributes;
    const email = userEmail || fallbackEmail || '';

    const cycleEndRaw = tx.payment_interval_end_date || attrs.payment_interval_end_date;
    const expiryDate = resolveExpiryDate(attrs);
    const expired = expiryDate ? new Date(expiryDate).getTime() <= NOW_MS : false;
    if (expired) return { skipped: 'expired', id: item.id, expiryDate };

    const usage = computeSessionUsage(attrs, tx);
    const commitmentLength = attrs.commitment_length ?? 0;
    const renewalCount = attrs.renewal_count ?? 0;

    return {
        record: {
            user_email: email,
            id: item.id,
            name: attrs.membership_name,
            start_date: attrs.start_date || attrs.calculated_start_datetime,
            expiry_date: expiryDate,
            is_expired: false,
            membership_status: attrs.status,
            type: 'membership',
            current_cycle_end_date: cycleEndRaw || null,
            session_usage_percentage: usage.pct,
            session_remaining: usage.remaining,
            total_sessions_included: usage.total,
            has_additional_package_purchase: true,
            is_rolling_contract: commitmentLength === 0 || renewalCount > commitmentLength,
        },
        userId,
    };
}

// ---------------- Main ----------------
async function main() {
    if (!fs.existsSync(READY_FILE)) {
        console.error(`❌ ${READY_FILE} not found`);
        process.exitCode = 1;
        return;
    }
    if (!MT_BASE_URL || !MT_TOKEN) throw new Error('MT_API_ENDPOINT / MT_ADMIN_TOKEN missing in .env');

    const allRecords = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'));
    if (!Array.isArray(allRecords)) {
        console.error(`❌ ${path.basename(READY_FILE)} is not a JSON array`);
        process.exitCode = 1;
        return;
    }

    let targets = allRecords.filter((r) => r.has_additional_package_purchase === true);
    if (LIMIT > 0) targets = targets.slice(0, LIMIT);
    console.log(`📄 ${path.basename(READY_FILE)}: ${allRecords.length} total, ${targets.length} with has_additional_package_purchase=true`);

    if (targets.length === 0) {
        console.log('✅ Nothing to update.');
        return;
    }

    // ---- Re-fetch latest membership data from MT ----
    console.log(`\n🔄 Re-fetching ${targets.length} membership(s) from MT (concurrency ${MT_CONCURRENCY}) ...`);
    const updated = [];
    const skipped = [];
    const failed = [];
    const queue = [...targets];
    let done = 0;

    const workers = Array.from({ length: Math.min(MT_CONCURRENCY, queue.length) }, async () => {
        while (queue.length > 0) {
            const t = queue.shift();
            try {
                const fresh = await fetchMembership(t.id);
                const built = buildLatestRecord(fresh, t.user_email);
                if (built.skipped) skipped.push({ id: t.id, reason: built.skipped, expiry_date: built.expiryDate });
                else updated.push(built.record);
            } catch (e) {
                failed.push({ id: t.id, user_email: t.user_email, error: e.message });
                console.warn(`  ⚠️ ${t.id}: ${e.message}`);
            }
            done++;
            if (done % 25 === 0 || done === targets.length) {
                console.log(`  … ${done}/${targets.length} fetched (updated ${updated.length}, skipped ${skipped.length}, failed ${failed.length})`);
            }
        }
    });
    await Promise.all(workers);

    console.log(`\n✅ MT refresh done: ${updated.length} updated, ${skipped.length} skipped (expired), ${failed.length} failed`);

    if (updated.length === 0) {
        console.log('✅ Nothing to push.');
        return;
    }

    if (DRY_RUN) {
        console.log('🔍 --dry-run: sample of records that would be upserted:');
        for (const r of updated.slice(0, 5)) {
            console.log(`   - ${r.id}  (${r.user_email})  ${r.name}`);
            console.log(`     expiry=${r.expiry_date} remaining=${r.session_remaining}/${r.total_sessions_included} usage=${r.session_usage_percentage}% flag=${r.has_additional_package_purchase}`);
        }
        console.log(`\n${updated.length} record(s) would be updated. Re-run without --dry-run to push.`);
        return;
    }

    console.log(`\n🚀 Upserting ${updated.length} record(s) to Klaviyo ...`);
    const synced = await syncToKlaviyo(updated);
    console.log(`\n✅ Done. ${synced}/${updated.length} record(s) updated on Klaviyo.`);

    if (failed.length > 0) {
        console.log('\nFailed memberships:');
        for (const f of failed) console.log(`  - ${f.id} (${f.user_email}): ${f.error}`);
    }
}

main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
