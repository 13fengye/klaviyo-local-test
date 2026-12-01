// sync_customer_profiles.js
//
// Backfill Klaviyo profiles from report-customers-details.csv.
//
// For each customer row we emit a Klaviyo event whose metric is
// `profile.created` (profile not yet in Klaviyo) or `profile.updated`
// (profile already exists). The event carries the profile attributes
// (firstName / lastName / email / phone / location / dob / preferred_club),
// so Klaviyo upserts the profile — same shape the MT `profile.created`
// webhook produces in handler_dev.js / handler_prod.js.
//
// If a row is missing identity-critical data (email, first name, last name),
// we reverse-look-up the customer from the MT `/users/{id}` API and fill the
// gaps. Values already present in the CSV always win.
//
// Usage:
//   node sync/sync_customer_profiles.js               # per-profile profile.created/updated events
//   node sync/sync_customer_profiles.js --bulk        # profile-bulk-import-jobs (upsert, no events)
//   node sync/sync_customer_profiles.js --dry-run     # preview, no Klaviyo writes
//   node sync/sync_customer_profiles.js --limit 5     # first 5 customers only
//   node sync/sync_customer_profiles.js --csv other.csv --concurrency 3
//
// --bulk uses POST /api/profile-bulk-import-jobs (up to 10,000 profiles per
// request, 5MB, burst 10/s steady 150/m) and does NOT emit profile.created /
// profile.updated events, so flows triggered by those metrics won't fire.
// Event mode uses POST /api/events/ (burst 350/s, steady 3500/m) and also
// updates profile attributes while firing the metric.
//
// 429s are waited out in both modes.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// ================= Configuration =================
const MT_BASE_URL = process.env.MT_API_ENDPOINT?.replace(/\/+$/, '');
const MT_TOKEN = process.env.MT_ADMIN_TOKEN;
const MT_HEADERS = {
    Authorization: `Bearer ${MT_TOKEN}`,
    Accept: 'application/vnd.api+json',
};

const KLAVIYO_API_KEY = process.env.KLAVIYO_PRIVATE_API_KEY;
const KLAVIYO_BASE_URL = process.env.KLAVIYO_BASE_URL || 'https://a.klaviyo.com/api';
const KLAVIYO_REVISION = '2026-10-15';
const KLAVIYO_HEADERS = {
    accept: 'application/vnd.api+json',
    revision: KLAVIYO_REVISION,
    'content-type': 'application/vnd.api+json',
    Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
};

const DEFAULT_CSV = path.join(__dirname, 'report-customers-details.csv');
const FAILED_FILE = path.join(__dirname, 'failed_profile_sync.json');

const MAX_FETCH_RETRIES = 4;

// ================= CLI args =================
const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const BULK = argv.includes('--bulk');
const LIMIT = (() => {
    const i = argv.indexOf('--limit');
    return i >= 0 ? parseInt(argv[i + 1], 10) : 0;
})();
const CSV_FILE = (() => {
    const i = argv.indexOf('--csv');
    if (i < 0) return DEFAULT_CSV;
    const p = argv[i + 1];
    return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
})();
const CONCURRENCY = (() => {
    const i = argv.indexOf('--concurrency');
    const v = i >= 0 ? parseInt(argv[i + 1], 10) : 5;
    return Number.isFinite(v) && v > 0 ? v : 5;
})();

// ================= CSV parsing =================
function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else field += ch;
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            row.push(field); field = '';
        } else if (ch === '\n') {
            row.push(field); rows.push(row); row = []; field = '';
        } else if (ch !== '\r') {
            field += ch;
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
}

function loadCustomers(csvPath) {
    const rows = parseCsv(fs.readFileSync(csvPath, 'utf-8')).filter((r) => r.some((c) => c.trim() !== ''));
    if (rows.length < 2) throw new Error(`CSV seems empty: ${csvPath}`);

    const header = rows[0].map((h) => h.trim());
    const idx = (name) => header.indexOf(name);
    const col = {
        id: idx('Customer ID'),
        email: idx('Email'),
        first: idx('First Name'),
        last: idx('Last Name'),
        phone: idx('Phone Number'),
        street: idx('Street'),
        apt: idx('Apt/Suite'),
        city: idx('City'),
        state: idx('State/Province'),
        postal: idx('Postal Code'),
        country: idx('Country'),
        birth: idx('Birth Date'),
        company: idx('Company Name'),
        homeLocation: idx('Home Location'),
    };

    const get = (r, i) => (i >= 0 ? (r[i] ?? '').trim() : '');

    return rows.slice(1).map((r) => ({
        customer_id: get(r, col.id),
        email: get(r, col.email).toLowerCase(),
        first_name: get(r, col.first),
        last_name: get(r, col.last),
        phone_number: get(r, col.phone),
        address_line1: get(r, col.street),
        address_line2: get(r, col.apt),
        city: get(r, col.city),
        state_province: get(r, col.state),
        postal_code: get(r, col.postal),
        country: get(r, col.country),
        birth_date: get(r, col.birth),
        company_name: get(r, col.company),
        home_location: get(r, col.homeLocation),
        mt_filled: false,
    }));
}

// ================= MT API =================
let mtThrottleUntil = 0;
async function waitForMtThrottle() {
    const now = Date.now();
    if (now < mtThrottleUntil) await new Promise((r) => setTimeout(r, mtThrottleUntil - now));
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
                const waitSec = retryAfter ? parseInt(retryAfter, 10) : (match ? parseInt(match[1], 10) : 60);
                mtThrottleUntil = Date.now() + (waitSec + 5) * 1000;
                console.warn(`  ⏳ MT 429, pausing ${waitSec + 5}s — ${url}`);
                await waitForMtThrottle();
                continue;
            }
            if (res.status >= 500 && attempt < MAX_FETCH_RETRIES) throw new Error(`HTTP ${res.status}`);
            throw new Error(`MT API [${res.status}] ${url}: ${detail.slice(0, 300)}`);
        } catch (e) {
            attempt++;
            if (attempt > MAX_FETCH_RETRIES) throw e;
            const wait = 2 ** attempt * 500;
            console.warn(`  ⚠️ MT fetch failed (${e.message}), retrying in ${wait}ms (${attempt}/${MAX_FETCH_RETRIES})`);
            await new Promise((r) => setTimeout(r, wait));
        }
    }
}

// `/users/{id}` is the authoritative source. `include=home_location` is not
// supported on every MT deployment; only then fall back to the plain resource.
async function fetchMtUser(customerId) {
    try {
        return await mtFetch(`/users/${customerId}?include=home_location`);
    } catch (e) {
        if (!/\[400\]/.test(e.message)) throw e;
        return mtFetch(`/users/${customerId}`);
    }
}

function extractMtUser(json) {
    const attrs = json?.data?.attributes || {};
    const included = json?.included || [];
    const includedLocation = included.find((i) => String(i.type || '').includes('location'));
    return {
        email: (attrs.email || '').toLowerCase(),
        first_name: attrs.first_name || '',
        last_name: attrs.last_name || '',
        phone_number: attrs.phone_number || '',
        address_line1: attrs.address_line1 || '',
        address_line2: attrs.address_line2 || '',
        city: attrs.city || '',
        state_province: attrs.state_province || '',
        postal_code: attrs.postal_code != null ? String(attrs.postal_code) : '',
        country: attrs.country || '',
        birth_date: attrs.birth_date || '',
        company_name: attrs.company_name || '',
        home_location:
            attrs.home_location?.name ||
            includedLocation?.attributes?.name ||
            includedLocation?.attributes?.location_name ||
            '',
    };
}

// Fill only the fields the CSV left blank; CSV values win.
function fillFromMt(customer, mt) {
    for (const [key, value] of Object.entries(mt)) {
        if (key === 'email' ? !customer.email : !customer[key]) {
            if (value) customer[key] = value;
        }
    }
    customer.mt_filled = true;
}

// ================= Klaviyo API =================
async function klaviyoRequest(method, url, body) {
    let networkAttempt = 0;
    let throttleRetries = 0;
    while (true) {
        const res = await fetch(url, {
            method,
            headers: KLAVIYO_HEADERS,
            body: body ? JSON.stringify(body) : undefined,
        });
        if (res.ok) return res;
        const text = await res.text().catch(() => '');

        if (res.status === 429 && throttleRetries < 10) {
            const retryAfter = res.headers.get('retry-after');
            const match = text.match(/Expected available in (\d+) seconds/i);
            const waitSec = retryAfter ? parseInt(retryAfter, 10) : (match ? parseInt(match[1], 10) : 10);
            throttleRetries++;
            console.warn(`  ⏳ Klaviyo 429, waiting ${waitSec + 2}s (attempt ${throttleRetries}/10)`);
            await new Promise((r) => setTimeout(r, (waitSec + 2) * 1000));
            continue;
        }
        if (res.status >= 500 && networkAttempt < 3) {
            networkAttempt++;
            await new Promise((r) => setTimeout(r, 2 ** networkAttempt * 500));
            continue;
        }
        throw new Error(`Klaviyo [${res.status}] ${method} ${url}: ${text.slice(0, 300)}`);
    }
}

async function profileExists(email) {
    const filter = `equals(email,"${email.replace(/"/g, '\\"')}")`;
    const url = `${KLAVIYO_BASE_URL}/profiles/?filter=${encodeURIComponent(filter)}&page[size]=1`;
    const res = await klaviyoRequest('GET', url);
    const json = await res.json().catch(() => ({}));
    return Array.isArray(json.data) && json.data.length > 0;
}

// ================= Row helpers =================
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isMissingIdentity(c) {
    return !EMAIL_RE.test(c.email) || !c.first_name || !c.last_name;
}

// "2026/11/30" or "1997-06-22" → "1997-06-22"; anything else is passed through.
function normalizeDate(value) {
    const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(value || '');
    if (!m) return value || '';
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
}

function buildLocation(customer) {
    const location = {};
    if (customer.country) location.country = customer.country;
    if (customer.address_line1) location.address1 = customer.address_line1;
    if (customer.address_line2) location.address2 = customer.address_line2;
    if (customer.city) location.city = customer.city;
    if (customer.state_province) location.region = customer.state_province;
    if (customer.postal_code) location.zip = customer.postal_code;
    return Object.keys(location).length > 0 ? location : null;
}

function buildProperties(customer) {
    const properties = {};
    const dob = normalizeDate(customer.birth_date);
    if (dob) properties.dob = dob;
    if (customer.home_location) properties.preferred_club = customer.home_location;
    return Object.keys(properties).length > 0 ? properties : null;
}

// Raw REST attribute names are snake_case (firstName etc. is the SDK's
// camelCase sugar), so the wire payload must use first_name / last_name.
function buildProfileAttributes(customer) {
    const attributes = {
        email: customer.email,
        first_name: customer.first_name,
        last_name: customer.last_name,
    };
    if (customer.phone_number) attributes.phone_number = customer.phone_number;
    if (customer.company_name) attributes.organization = customer.company_name;
    const location = buildLocation(customer);
    if (location) attributes.location = location;
    const properties = buildProperties(customer);
    if (properties) attributes.properties = properties;
    return attributes;
}

function buildEvent(customer, metricName) {
    return {
        data: {
            type: 'event',
            attributes: {
                metric: {
                    data: { type: 'metric', attributes: { name: metricName } },
                },
                properties: { email: customer.email },
                profile: { data: { type: 'profile', attributes: buildProfileAttributes(customer) } },
            },
        },
    };
}

function buildProfileUpsert(customer) {
    return { type: 'profile', attributes: buildProfileAttributes(customer) };
}

async function sendEvent(payload) {
    await klaviyoRequest('POST', `${KLAVIYO_BASE_URL}/events/`, payload);
}

// ================= Bulk profile import =================
const BULK_MAX_PER_JOB = 10000;           // API hard limit per request
const BULK_MAX_BYTES = 5 * 1024 * 1024;   // API hard limit per request

function chunkProfiles(profiles, maxCount, maxBytes) {
    const chunks = [];
    let current = [];
    let currentBytes = 2;
    for (const profile of profiles) {
        const size = JSON.stringify(profile).length + 1;
        if (current.length >= maxCount || (current.length > 0 && currentBytes + size > maxBytes)) {
            chunks.push(current);
            current = [];
            currentBytes = 2;
        }
        current.push(profile);
        currentBytes += size;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
}

async function pollImportJob(jobId) {
    const url = `${KLAVIYO_BASE_URL}/profile-bulk-import-jobs/${jobId}`;
    for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        try {
            const res = await klaviyoRequest('GET', url);
            const json = await res.json().catch(() => ({}));
            const status = json?.data?.attributes?.status;
            if (status === 'complete') return { status, errors: json?.data?.attributes?.failed_count ?? 0 };
            if (status === 'failed') return { status, errors: json?.data?.attributes?.failed_count ?? null };
        } catch (e) {
            console.warn(`  ⚠️ Job ${jobId} status check failed: ${e.message}`);
        }
    }
    return { status: 'timeout', errors: null };
}

// Profile bulk import upserts by email — no profile.created / profile.updated
// metric is emitted, so flows listening on those events will not trigger.
async function importProfilesBulk(customers, failed) {
    const chunks = chunkProfiles(customers.map(buildProfileUpsert), BULK_MAX_PER_JOB, BULK_MAX_BYTES);
    let accepted = 0;

    for (const chunk of chunks) {
        const payload = {
            data: {
                type: 'profile-bulk-import-job',
                attributes: { profiles: { data: chunk } },
            },
        };
        try {
            const res = await klaviyoRequest('POST', `${KLAVIYO_BASE_URL}/profile-bulk-import-jobs`, payload);
            const json = await res.json().catch(() => ({}));
            const jobId = json?.data?.id;
            accepted += chunk.length;
            console.log(`  ✅ Bulk import job ${jobId ?? '(no id)'} accepted: ${chunk.length} profile(s)`);

            if (jobId) {
                const result = await pollImportJob(jobId);
                console.log(`  📦 Job ${jobId} → ${result.status}${result.errors != null ? ` (failed: ${result.errors})` : ''}`);
                if (result.status === 'failed') {
                    failed.push({ reason: 'bulk_import_job_failed', job_id: jobId, count: chunk.length });
                }
            }
        } catch (e) {
            failed.push({ reason: 'bulk_import_failed', count: chunk.length, error: e.message });
        }
    }
    return accepted;
}

// ================= Concurrency pool =================
async function runPool(items, concurrency, worker) {
    const queue = [...items];
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (queue.length > 0) {
            await worker(queue.shift());
        }
    });
    await Promise.all(workers);
}

// ================= Main =================
async function main() {
    console.log(`📄 CSV: ${CSV_FILE}`);
    if (!fs.existsSync(CSV_FILE)) throw new Error(`CSV not found: ${CSV_FILE}`);
    console.log(`🌐 MT: ${MT_BASE_URL}`);
    console.log(`🌐 Klaviyo: ${KLAVIYO_BASE_URL} (revision ${KLAVIYO_REVISION})`);
    if (DRY_RUN) console.log('🔍 dry-run: no Klaviyo writes');

    if (!MT_BASE_URL || !MT_TOKEN) {
        console.warn('⚠️ MT_API_ENDPOINT / MT_ADMIN_TOKEN missing — MT fallback will be disabled');
    }
    if (!KLAVIYO_API_KEY && !DRY_RUN) throw new Error('KLAVIYO_PRIVATE_API_KEY is required');

    // --- 1. Load CSV and dedupe by email ---
    let customers = loadCustomers(CSV_FILE);
    if (LIMIT > 0) customers = customers.slice(0, LIMIT);

    const seen = new Set();
    const unique = [];
    let duplicates = 0;
    for (const c of customers) {
        const key = c.email;
        if (key && seen.has(key)) { duplicates++; continue; }
        if (key) seen.add(key);
        unique.push(c);
    }
    console.log(`👥 ${customers.length} row(s) → ${unique.length} unique (${duplicates} duplicate email(s) skipped)`);

    // --- 2. MT reverse lookup for rows missing identity data ---
    const needMt = unique.filter((c) => isMissingIdentity(c) && c.customer_id && MT_TOKEN);
    console.log(`🔧 ${needMt.length} row(s) missing email/first/last name → MT /users/{id}`);

    let mtFilled = 0;
    await runPool(needMt, Math.min(CONCURRENCY, 5), async (c) => {
        try {
            const json = await fetchMtUser(c.customer_id);
            fillFromMt(c, extractMtUser(json));
            mtFilled++;
        } catch (e) {
            console.warn(`  ⚠️ MT /users/${c.customer_id} failed: ${e.message}`);
        }
    });

    const invalid = unique.filter((c) => !EMAIL_RE.test(c.email));
    for (const c of invalid) {
        console.warn(`  ⚠️ No valid email for customer ${c.customer_id} (${c.first_name} ${c.last_name}) — skipped`);
    }

    // --- 3. Sync to Klaviyo (bulk profile import, or per-profile events) ---
    const failed = [];
    const candidates = unique.filter((c) => EMAIL_RE.test(c.email));
    let sent = 0;
    let created = 0;
    let updated = 0;

    if (BULK) {
        console.log(`📊 bulk mode: ${candidates.length} profile(s) → POST /profile-bulk-import-jobs`);
        if (DRY_RUN) {
            const sample = {
                data: {
                    type: 'profile-bulk-import-job',
                    attributes: { profiles: { data: candidates.slice(0, 3).map(buildProfileUpsert) } },
                },
            };
            console.log(JSON.stringify(sample, null, 2));
            sent = candidates.length;
        } else {
            sent = await importProfilesBulk(candidates, failed);
        }
    } else {
        const plan = [];
        await runPool(candidates, CONCURRENCY, async (c) => {
            try {
                if (DRY_RUN) {
                    plan.push({ customer: c, metric: 'profile.created' });
                    return;
                }
                const exists = await profileExists(c.email);
                plan.push({ customer: c, metric: exists ? 'profile.updated' : 'profile.created' });
            } catch (e) {
                failed.push({ customer_id: c.customer_id, email: c.email, reason: 'profile_lookup_failed', error: e.message });
            }
        });

        created = plan.filter((p) => p.metric === 'profile.created').length;
        updated = plan.filter((p) => p.metric === 'profile.updated').length;
        if (DRY_RUN) {
            console.log(`📊 dry-run: ${plan.length} profile(s) would be synced (existence not checked; profile.created or profile.updated at runtime)`);
        } else {
            console.log(`📊 plan: ${created} profile.created, ${updated} profile.updated, ${invalid.length} skipped`);
        }

        const prefix = DRY_RUN ? '[dry-run] ' : '';
        await runPool(plan, CONCURRENCY, async ({ customer, metric }) => {
            const payload = buildEvent(customer, metric);
            if (DRY_RUN) {
                if (sent < 3) console.log(`  ${prefix}${customer.email} → ${metric}\n${JSON.stringify(payload, null, 2)}`);
                sent++;
                return;
            }
            try {
                await sendEvent(payload);
                sent++;
                if (sent % 50 === 0) console.log(`  ✅ ${sent}/${plan.length} events sent`);
            } catch (e) {
                failed.push({ customer_id: customer.customer_id, email: customer.email, reason: 'event_failed', error: e.message });
            }
        });
    }

    // --- 4. Summary ---
    console.log('\n================ Summary ================');
    console.log(`Rows read             : ${customers.length}`);
    console.log(`Unique customers      : ${unique.length}`);
    console.log(`Missing identity      : ${needMt.length} (MT filled: ${mtFilled})`);
    if (BULK) {
        console.log(`Bulk profiles accepted: ${sent}`);
    } else {
        console.log(`profile.created       : ${created}`);
        console.log(`profile.updated       : ${updated}`);
        console.log(`Events sent           : ${sent}`);
    }
    console.log(`Failed                : ${failed.length}`);
    console.log('==========================================');

    if (failed.length > 0) {
        fs.writeFileSync(FAILED_FILE, JSON.stringify(failed, null, 2), 'utf-8');
        console.log(`Failed details → ${FAILED_FILE}`);
        for (const f of failed.slice(0, 10)) {
            console.log(`  ❌ ${f.customer_id ?? '-'} ${f.email ?? '-'} — ${f.reason}: ${f.error}`);
        }
        if (failed.length > 10) console.log(`  ... ${failed.length - 10} more (see file)`);
    }
}

main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
