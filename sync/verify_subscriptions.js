// verify_subscriptions.js — read-only check of Klaviyo subscription consent.
//
// Reads subscriptions_to_sync.csv (what we intended to submit) and fetches the
// actual consent from GET /api/profiles?additional-fields[profile]=subscriptions,
// then reports mismatches to subscription_verification_mismatches.csv.
//
// Usage:
//   node sync/verify_subscriptions.js
//   node sync/verify_subscriptions.js --concurrency 3

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.join(__dirname, '..', '.env') });

const KLAVIYO_API_KEY = process.env.KLAVIYO_PRIVATE_API_KEY;
const BASE = process.env.KLAVIYO_BASE_URL || 'https://a.klaviyo.com/api';
const REVISION = '2026-10-15';
const HEADERS = {
    accept: 'application/vnd.api+json',
    revision: REVISION,
    Authorization: `Klaviyo-API-Key ${KLAVIYO_API_KEY}`,
};

const IN_FILE = path.join(__dirname, 'subscriptions_to_sync.csv');
const OUT_CSV = path.join(__dirname, 'subscription_verification_mismatches.csv');

const argv = process.argv.slice(2);
const CONCURRENCY = (() => {
    const i = argv.indexOf('--concurrency');
    return i >= 0 ? parseInt(argv[i + 1], 10) : 5;
})();

function parseCsv(text) {
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
            } else field += ch;
        } else if (ch === '"') inQuotes = true;
        else if (ch === ',') { row.push(field); field = ''; }
        else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (ch !== '\r') field += ch;
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const csvEscape = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

async function getProfile(email) {
    const url = `${BASE}/profiles?filter=${encodeURIComponent(`equals(email,"${email}")`)}&additional-fields%5Bprofile%5D=subscriptions`;
    for (let attempt = 0; attempt <= 4; attempt++) {
        let res;
        try {
            res = await fetch(url, { headers: HEADERS });
        } catch (e) {
            if (attempt < 4) { await new Promise((r) => setTimeout(r, 2 ** attempt * 500)); continue; }
            throw e;
        }
        if (res.ok) {
            const json = await res.json();
            return json?.data?.[0]?.attributes?.subscriptions ?? null;
        }
        const text = await res.text().catch(() => '');
        if (res.status === 429) {
            const m = /Expected available in (\d+) seconds/i.exec(text);
            const wait = (m ? parseInt(m[1], 10) : 10) + 2;
            await new Promise((r) => setTimeout(r, wait * 1000));
            continue;
        }
        throw new Error(`Klaviyo [${res.status}] ${text.slice(0, 200)}`);
    }
}

async function main() {
    if (!KLAVIYO_API_KEY) throw new Error('KLAVIYO_PRIVATE_API_KEY is required');
    if (!fs.existsSync(IN_FILE)) throw new Error(`Missing ${IN_FILE} (run sync_customer_subscriptions.js first)`);

    const table = parseCsv(fs.readFileSync(IN_FILE, 'utf-8'));
    const header = table[0].map((h) => h.trim());
    const col = {
        id: header.indexOf('Customer ID'),
        email: header.indexOf('Email'),
        phone: header.indexOf('Phone Number'),
        emailConsent: header.indexOf('Email Consent'),
        waConsent: header.indexOf('WhatsApp Consent'),
        consentedAt: header.indexOf('Consented At'),
    };

    const expected = table.slice(1).map((r) => {
        const get = (i) => (i >= 0 ? (r[i] || '').trim() : '');
        return {
            customer_id: get(col.id),
            email: get(col.email).toLowerCase(),
            phone: get(col.phone),
            expectEmail: get(col.emailConsent) === 'SUBSCRIBED',
            expectWhatsapp: get(col.waConsent) === 'SUBSCRIBED',
            consentedAt: get(col.consentedAt),
        };
    });

    console.log(`🔍 verifying ${expected.length} profile(s) against ${BASE}`);

    const mismatches = [];
    let checked = 0, emailOk = 0, waOk = 0;

    const queue = [...expected];
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        while (queue.length > 0) {
            const e = queue.shift();
            let actual = null;
            try {
                actual = await getProfile(e.email);
            } catch (err) {
                mismatches.push({ ...e, note: `lookup failed: ${err.message}` });
                checked++;
                continue;
            }
            if (!actual) {
                mismatches.push({ ...e, note: 'profile not found in Klaviyo' });
                checked++;
                continue;
            }

            const aEmail = actual?.email?.marketing?.consent ?? 'UNKNOWN';
            const aWa = actual?.whatsapp?.marketing?.consent ?? 'UNKNOWN';
            const emailPass = !e.expectEmail || aEmail === 'SUBSCRIBED';
            const waPass = !e.expectWhatsapp || aWa === 'SUBSCRIBED';
            if (e.expectEmail && emailPass) emailOk++;
            if (e.expectWhatsapp && waPass) waOk++;

            if (!emailPass || !waPass) {
                mismatches.push({ ...e, actualEmail: aEmail, actualWa: aWa });
            }
            checked++;
            if (checked % 20 === 0) console.log(`  … ${checked}/${expected.length}`);
        }
    });
    await Promise.all(workers);

    console.log('\n================ Verification ================');
    console.log(`Profiles checked        : ${checked}`);
    console.log(`Email SUBSCRIBED  ok    : ${emailOk}/${expected.filter((e) => e.expectEmail).length}`);
    console.log(`WhatsApp SUBSCRIBED ok  : ${waOk}/${expected.filter((e) => e.expectWhatsapp).length}`);
    console.log(`Mismatches              : ${mismatches.length}`);
    console.log('==============================================');

    if (mismatches.length > 0) {
        const head = ['Customer ID', 'Email', 'Phone Number', 'Expected Email', 'Actual Email',
            'Expected WhatsApp', 'Actual WhatsApp', 'Note'];
        const lines = [head.map(csvEscape).join(',')];
        for (const m of mismatches) {
            lines.push([m.customer_id, m.email, m.phone, m.expectEmail, m.actualEmail ?? '-',
                m.expectWhatsapp, m.actualWa ?? '-', m.note ?? ''].map(csvEscape).join(','));
        }
        fs.writeFileSync(OUT_CSV, `${lines.join('\n')}\n`, 'utf-8');
        console.log(`Mismatches → ${OUT_CSV}`);
    } else if (fs.existsSync(OUT_CSV)) {
        fs.unlinkSync(OUT_CSV);
    }
}

main().catch((err) => {
    console.error('Unhandled error:', err);
    process.exitCode = 1;
});
