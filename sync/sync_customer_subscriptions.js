// sync_customer_subscriptions.js
//
// Backfill Klaviyo subscription consent from report-customers-details.csv.
//
// For each row:
//   - "Marketing Opt-In"     = true → consent SUBSCRIBED for email marketing
//   - "Marketing SMS Opt-In" = true → consent SUBSCRIBED for WHATSAPP marketing
//     (in the MT export this column stores WhatsApp consent, matching the
//      handler_dev.js profile.created mapping)
//   - both false                    → row is skipped entirely
//
// Uses POST /api/profile-subscription-bulk-create-jobs with ONE profile per
// request (same shape as handler_dev.js profile.created), so a single bad
// phone number only fails that profile. Rate limit: burst 75/s steady 750/m.
// Scope required on the private key: lists:write, profiles:write,
// subscriptions:write.
//
// Rows that need subscribing are written to subscriptions_to_sync.csv;
// failed / partial failures are written to failed_subscriptions.csv.
//
// By default the job is sent with `historical_import: true` and a per-profile
// `consented_at` taken from "Join Date" (fallback "Created At Date"), so no
// double opt-in confirmation emails are sent and no "Added to list" flows are
// triggered. Pass --no-historical to use the account's default opt-in flow.
//
// NOTE: this endpoint also removes UNSUBSCRIBE / SPAM_REPORT / USER_SUPPRESSED
// suppressions for the submitted profiles, so only CSVs that represent真实
// consent should be imported.
//
// Usage:
//   node sync/sync_customer_subscriptions.js --dry-run
//   node sync/sync_customer_subscriptions.js --limit 5
//   node sync/sync_customer_subscriptions.js
//   node sync/sync_customer_subscriptions.js --no-historical
//   node sync/sync_customer_subscriptions.js --csv other.csv --source "MT Backfill"

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

// ================= Configuration =================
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
const FAILED_CSV = path.join(__dirname, 'failed_subscriptions.csv');
const OUT_FILE = path.join(__dirname, 'subscriptions_to_sync.csv');
const SUBSCRIBE_CONCURRENCY = 5;   // parallel single-profile requests
const MAX_FETCH_RETRIES = 4;

// ================= CLI args =================
const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const HISTORICAL = !argv.includes('--no-historical');
const RETRY_FAILED = argv.includes('--retry-failed');
const LIMIT = (() => {
    const i = argv.indexOf('--limit');
    return i >= 0 ? parseInt(argv[i + 1], 10) : 0;
})();
const CUSTOM_SOURCE = (() => {
    const i = argv.indexOf('--source');
    return i >= 0 ? argv[i + 1] : 'MT CSV Backfill';
})();
const CSV_FILE = (() => {
    const i = argv.indexOf('--csv');
    if (i < 0) return DEFAULT_CSV;
    const p = argv[i + 1];
    return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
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

function loadRows(csvPath) {
    const raw = parseCsv(fs.readFileSync(csvPath, 'utf-8')).filter((r) => r.some((c) => c.trim() !== ''));
    if (raw.length < 2) throw new Error(`CSV seems empty: ${csvPath}`);

    const header = raw[0].map((h) => h.trim());
    const idx = (name) => header.indexOf(name);
    const col = {
        id: idx('Customer ID'),
        email: idx('Email'),
        phone: idx('Phone Number'),
        emailOptIn: idx('Marketing Opt-In'),
        smsOptIn: idx('Marketing SMS Opt-In'),
        joinDate: idx('Join Date'),
        createdAt: idx('Created At Date'),
    };
    const get = (r, i) => (i >= 0 ? (r[i] ?? '').trim() : '');

    return raw.slice(1).map((r) => ({
        customer_id: get(r, col.id),
        email: get(r, col.email).toLowerCase(),
        phone: normalizePhone(get(r, col.phone)),
        emailOptIn: isTrue(get(r, col.emailOptIn)),
        smsOptIn: isTrue(get(r, col.smsOptIn)),
        joinDate: get(r, col.joinDate),
        createdAt: get(r, col.createdAt),
    }));
}

function isTrue(value) {
    return ['true', '1', 'yes', 'y'].includes(String(value).trim().toLowerCase());
}

// MT exports sometimes drop the leading "+" (e.g. 447708971213).
function normalizePhone(value) {
    const s = String(value || '').trim();
    if (!s) return '';
    if (s.startsWith('+')) return s;
    return /^\d{10,15}$/.test(s) ? `+${s}` : s;
}

// "2026/11/30" / "1997-06-22" → ISO string (UTC midnight); null if unparseable.
function toIsoDate(value) {
    const m = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})/.exec(value || '');
    if (!m) return null;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return isNaN(d.getTime()) ? null : d.toISOString();
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function csvEscape(value) {
    const s = value == null ? '' : String(value);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function writeFailedCsv(partial, failed) {
    const header = [
        'Customer ID', 'Email', 'Phone Number',
        'Marketing Opt-In', 'Marketing SMS Opt-In',
        'Result', 'Error',
    ];
    const lines = [header.map(csvEscape).join(',')];
    const push = (t, result, error) => lines.push([
        t.customer_id, t.email, t.phone, t.emailOptIn, t.smsOptIn, result, error,
    ].map(csvEscape).join(','));
    for (const p of partial) push(p.target, 'partial: email applied, whatsapp failed', p.error);
    for (const f of failed) push(f.target, 'failed', f.error);
    fs.writeFileSync(FAILED_CSV, `${lines.join('\n')}\n`, 'utf-8');
}

// Dump the rows that will actually be subscribed (payload preview).
function writeTargetsCsv(targets) {
    const header = [
        'Customer ID', 'Email', 'Phone Number',
        'Marketing Opt-In', 'Marketing SMS Opt-In',
        'Email Consent', 'WhatsApp Consent', 'Consented At',
    ];
    const lines = [header.map(csvEscape).join(',')];
    for (const t of targets) {
        lines.push([
            t.customer_id,
            t.email,
            t.phone,
            t.emailOptIn,
            t.smsOptIn,
            t.emailOptIn ? 'SUBSCRIBED' : '',
            t.smsOptIn && t.phone ? 'SUBSCRIBED' : '',
            t.consented_at || '',
        ].map(csvEscape).join(','));
    }
    fs.writeFileSync(OUT_FILE, `${lines.join('\n')}\n`, 'utf-8');
}

// ================= Klaviyo request with 429 backoff =================
async function klaviyoRequest(method, url, body) {
    let networkAttempt = 0;
    let throttleRetries = 0;
    while (true) {
        let res;
        try {
            res = await fetch(url, {
                method,
                headers: KLAVIYO_HEADERS,
                body: body ? JSON.stringify(body) : undefined,
            });
        } catch (e) {
            // Transient network failure (ECONNRESET, DNS, socket hang up...).
            if (networkAttempt < MAX_FETCH_RETRIES) {
                networkAttempt++;
                console.warn(`  ⚠️ Network error (${e.message}), retry ${networkAttempt}/${MAX_FETCH_RETRIES}`);
                await new Promise((r) => setTimeout(r, 2 ** networkAttempt * 500));
                continue;
            }
            throw e;
        }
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
        if (res.status >= 500 && networkAttempt < MAX_FETCH_RETRIES) {
            networkAttempt++;
            await new Promise((r) => setTimeout(r, 2 ** networkAttempt * 500));
            continue;
        }
        throw new Error(`Klaviyo [${res.status}] ${method} ${url}: ${text.slice(0, 300)}`);
    }
}

// ================= Payload =================
function buildProfile(customer, consentedAt) {
    const subscriptions = {};
    if (customer.emailOptIn && customer.email) {
        const marketing = { consent: 'SUBSCRIBED' };
        if (consentedAt) marketing.consented_at = consentedAt;
        subscriptions.email = { marketing };
    }
    // "Marketing SMS Opt-In" in the MT export actually represents WhatsApp
    // consent (same mapping as handler_dev.js profile.created).
    if (customer.smsOptIn && customer.phone) {
        const marketing = { consent: 'SUBSCRIBED' };
        if (consentedAt) marketing.consented_at = consentedAt;
        subscriptions.whatsapp = {
            marketing,
        };
    }

    const attributes = { email: customer.email, subscriptions };
    if (customer.phone) attributes.phone_number = customer.phone;
    return { type: 'profile', attributes };
}

// Build retry targets from failed_subscriptions.csv (--retry-failed).
// "partial" rows already have email applied, so only WhatsApp is retried.
function loadRetryTargets() {
    if (!fs.existsSync(FAILED_CSV)) throw new Error(`Nothing to retry: ${FAILED_CSV} not found`);

    const readCsv = (file) => parseCsv(fs.readFileSync(file, 'utf-8')).filter((r) => r.some((c) => c.trim() !== ''));
    const failedRows = readCsv(FAILED_CSV).slice(1);

    // Reuse the consented_at that was submitted last time (per email).
    const consentByEmail = new Map();
    let fallbackDate = null;
    if (fs.existsSync(OUT_FILE)) {
        const outRows = readCsv(OUT_FILE).slice(1);
        const header = readCsv(OUT_FILE)[0].map((h) => h.trim());
        const iMail = header.indexOf('Email');
        const iConsent = header.indexOf('Consented At');
        for (const r of outRows) {
            const email = (r[iMail] || '').trim().toLowerCase();
            const at = (r[iConsent] || '').trim();
            if (email && at) consentByEmail.set(email, at);
        }
        const dates = [...consentByEmail.values()].sort();
        fallbackDate = dates[0] || null;
    }

    const byEmail = new Map();
    for (const r of failedRows) {
        const email = (r[1] || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email)) continue;
        const partialRow = /^partial/i.test(r[5] || '');
        const target = {
            customer_id: (r[0] || '').trim(),
            email,
            phone: (r[2] || '').trim(),
            emailOptIn: !partialRow && isTrue(r[3]),
            smsOptIn: isTrue(r[4]),
            joinDate: '',
            createdAt: '',
            consented_at: consentByEmail.get(email) || fallbackDate,
        };
        if (!target.emailOptIn && !(target.smsOptIn && target.phone)) continue;
        const existing = byEmail.get(email);
        if (existing) {
            existing.emailOptIn = existing.emailOptIn || target.emailOptIn;
            existing.smsOptIn = existing.smsOptIn || target.smsOptIn;
        } else {
            byEmail.set(email, target);
        }
    }

    if (HISTORICAL && [...byEmail.values()].some((t) => !t.consented_at)) {
        throw new Error('historical_import needs consented_at; run without --retry-failed first so subscriptions_to_sync.csv exists.');
    }
    return [...byEmail.values()];
}

// ================= Main =================
async function main() {
    console.log(`📄 CSV   : ${CSV_FILE}`);
    console.log(`🌐 Klaviyo: ${KLAVIYO_BASE_URL} (revision ${KLAVIYO_REVISION})`);
    console.log(`⚙️  historical_import: ${HISTORICAL}${HISTORICAL ? ' (no double opt-in email, no list flows)' : ''}`);
    if (DRY_RUN) console.log('🔍 dry-run: no Klaviyo writes');
    if (!KLAVIYO_API_KEY && !DRY_RUN) throw new Error('KLAVIYO_PRIVATE_API_KEY is required');
    let targets;
    let emailCount = 0;
    let smsCount = 0;
    let rowsRead = 0;
    const skippedBothFalse = [];
    const skippedNoEmail = [];
    const skippedSmsNoPhone = [];

    if (RETRY_FAILED) {
        console.log(`🔁 retry-failed: reading ${FAILED_CSV}`);
        targets = loadRetryTargets();
        emailCount = targets.filter((t) => t.emailOptIn).length;
        smsCount = targets.filter((t) => t.smsOptIn && t.phone).length;
        console.log(`👥 ${targets.length} failed row(s) → retry (email ${emailCount}, whatsapp ${smsCount})`);
    } else {
        if (!fs.existsSync(CSV_FILE)) throw new Error(`CSV not found: ${CSV_FILE}`);

        let rows = loadRows(CSV_FILE);
        if (LIMIT > 0) rows = rows.slice(0, LIMIT);
        rowsRead = rows.length;

        // Fallback consent date: earliest parseable join/created date in the file.
        const allDates = rows
            .flatMap((r) => [toIsoDate(r.joinDate), toIsoDate(r.createdAt)])
            .filter(Boolean)
            .sort();
        const fallbackDate = allDates[0];
        if (HISTORICAL && !fallbackDate) {
            throw new Error('historical_import needs a past "Join Date" / "Created At Date"; none parseable. Use --no-historical.');
        }

        const byEmail = new Map();

        for (const row of rows) {
            if (!row.emailOptIn && !row.smsOptIn) {
                skippedBothFalse.push(row);
                continue;
            }
            if (!EMAIL_RE.test(row.email)) {
                skippedNoEmail.push(row);
                continue;
            }
            if (row.smsOptIn && !row.phone) skippedSmsNoPhone.push(row);

            // Merge duplicates: opt-in is sticky (any row saying true wins).
            const existing = byEmail.get(row.email);
            if (existing) {
                existing.emailOptIn = existing.emailOptIn || row.emailOptIn;
                existing.smsOptIn = existing.smsOptIn || row.smsOptIn;
                if (!existing.phone && row.phone) existing.phone = row.phone;
                if (!existing.customer_id && row.customer_id) existing.customer_id = row.customer_id;
                if (!existing.joinDate && row.joinDate) existing.joinDate = row.joinDate;
                if (!existing.createdAt && row.createdAt) existing.createdAt = row.createdAt;
            } else {
                byEmail.set(row.email, { ...row });
            }
        }

        targets = [...byEmail.values()];
        emailCount = targets.filter((t) => t.emailOptIn).length;
        smsCount = targets.filter((t) => t.smsOptIn && t.phone).length;
        console.log(`👥 ${rows.length} row(s) read → ${targets.length} to subscribe`);
        console.log(`   skip (both opt-in false): ${skippedBothFalse.length}`);
        console.log(`   skip (no valid email)   : ${skippedNoEmail.length}`);
        console.log(`   sms/whatsapp opted-in but no phone: ${skippedSmsNoPhone.length} (WhatsApp consent omitted)`);
        console.log(`📊 email marketing: ${emailCount}, whatsapp marketing: ${smsCount}`);

        for (const row of skippedNoEmail.slice(0, 10)) {
            console.warn(`  ⚠️ No valid email, skipped: ${row.joinDate || '-'} (email opt-in=${row.emailOptIn}, sms=${row.smsOptIn})`);
        }

        for (const t of targets) {
            t.consented_at = HISTORICAL
                ? (toIsoDate(t.joinDate) || toIsoDate(t.createdAt) || fallbackDate)
                : null;
        }
        writeTargetsCsv(targets);
        console.log(`📝 ${targets.length} row(s) written → ${OUT_FILE}`);
    }

    if (targets.length === 0) {
        console.log('✅ Nothing to subscribe.');
        return;
    }

    const failed = [];
    const partial = [];
    let accepted = 0;
    let done = 0;

    const baseAttributes = { custom_source: CUSTOM_SOURCE };

    async function postProfile(profile) {
        const attributes = { ...baseAttributes, profiles: { data: [profile] } };
        if (HISTORICAL) attributes.historical_import = true;
        const payload = { data: { type: 'profile-subscription-bulk-create-job', attributes } };
        await klaviyoRequest('POST', `${KLAVIYO_BASE_URL}/profile-subscription-bulk-create-jobs`, payload);
    }

    if (DRY_RUN) {
        const sample = buildProfile(targets[0], targets[0].consented_at);
        const attributes = { ...baseAttributes, profiles: { data: [sample] } };
        if (HISTORICAL) attributes.historical_import = true;
        console.log('\n[dry-run] sample payload (one profile per request):');
        console.log(JSON.stringify({ data: { type: 'profile-subscription-bulk-create-job', attributes } }, null, 2));
        accepted = targets.length;
    } else {
        // Klaviyo rejects a backdated consented_at that is later than the
        // profile's existing subscription date. Retry just before that date.
        const earlierConsentIso = (message) => {
            const m = /backdated consent date \[[^\]]+\] is after current subscription date \[([^\]]+)\]/.exec(message || '');
            if (!m) return null;
            const raw = m[1].replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
            const d = new Date(raw);
            return isNaN(d.getTime()) ? null : new Date(d.getTime() - 60 * 1000).toISOString();
        };

        const postWithConsent = async (t, consentIso) => {
            try {
                await postProfile(buildProfile(t, consentIso));
                return { ok: true };
            } catch (e) {
                const earlier = earlierConsentIso(e.message);
                if (!earlier || earlier === consentIso) return { ok: false, error: e };
                try {
                    await postProfile(buildProfile(t, earlier));
                    return { ok: true };
                } catch (e2) {
                    return { ok: false, error: e2 };
                }
            }
        };

        // Subscribe one profile per request (mirrors handler_dev.js) so a bad
        // phone number only fails that profile instead of the whole batch.
        const queue = [...targets];
        const workers = Array.from({ length: Math.min(SUBSCRIBE_CONCURRENCY, queue.length) }, async () => {
            while (queue.length > 0) {
                const t = queue.shift();
                const result = await postWithConsent(t, t.consented_at);
                if (result.ok) {
                    accepted++;
                } else if (t.emailOptIn && t.smsOptIn) {
                    // SMS consent failed (region not provisioned / bad number).
                    // Retry with email consent only so email isn't lost.
                    const emailOnly = await postWithConsent({ ...t, smsOptIn: false }, t.consented_at);
                    if (emailOnly.ok) partial.push({ target: t, error: result.error.message });
                    else failed.push({ target: t, error: emailOnly.error.message });
                } else {
                    failed.push({ target: t, error: result.error.message });
                }
                done++;
                if (done % 25 === 0) console.log(`  … ${done}/${targets.length} processed (ok ${accepted}, partial ${partial.length}, failed ${failed.length})`);
            }
        });
        await Promise.all(workers);
    }

    console.log('\n================ Summary ================');
    console.log(`Rows read             : ${RETRY_FAILED ? targets.length : rowsRead}`);
    console.log(`Profiles subscribed   : ${accepted}`);
    console.log(`  email marketing     : ${emailCount}`);
    console.log(`  whatsapp marketing   : ${smsCount}`);
    console.log(`Partial (sms dropped) : ${partial.length}`);
    console.log(`Failed                : ${failed.length}`);
    console.log(`Skipped (both false)  : ${skippedBothFalse.length}`);
    console.log(`Skipped (no email)    : ${skippedNoEmail.length}`);
    console.log('==========================================');

    if (partial.length > 0 || failed.length > 0) {
        writeFailedCsv(partial, failed);
        console.log(`Failed/partial rows → ${FAILED_CSV}`);
    } else if (fs.existsSync(FAILED_CSV)) {
        fs.unlinkSync(FAILED_CSV);
        console.log(`✅ No failures left; removed ${path.basename(FAILED_CSV)}`);
    }
}

main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
