// ============================================================
// POST /api/sync (header: Authorization: Bearer <token>)
// Sinkronisasi parsial (upsert) dari ekstensi browser.
// Hanya menambah atau memperbarui baris yang dikirim tanpa menghapus data lama.
// ============================================================
import { requireAuth, corsHeaders } from '../_lib/auth.js';

const CREATE_AD_CAMPAIGNS_SQL = `
CREATE TABLE IF NOT EXISTS ad_campaigns (
    campaignId TEXT,
    periodKey TEXT,
    platform TEXT DEFAULT 'Shopee',
    namaKampanye TEXT,
    jenisIklan TEXT,
    status TEXT,
    itemId TEXT DEFAULT '',
    sku TEXT DEFAULT '',
    biaya REAL DEFAULT 0,
    omzetIklan REAL DEFAULT 0,
    roas REAL DEFAULT 0,
    acos REAL DEFAULT 0,
    impresi INTEGER DEFAULT 0,
    klik INTEGER DEFAULT 0,
    ctr REAL DEFAULT 0,
    cpc REAL DEFAULT 0,
    cpm REAL DEFAULT 0,
    konversi INTEGER DEFAULT 0,
    itemTerjual INTEGER DEFAULT 0,
    dailyBudget REAL DEFAULT 0,
    startTime INTEGER DEFAULT 0,
    endTime INTEGER DEFAULT 0,
    updatedAt INTEGER DEFAULT 0,
    modeBidding TEXT DEFAULT '',
    atc INTEGER DEFAULT 0,
    atcRate REAL DEFAULT 0,
    convRate REAL DEFAULT 0,
    omzetLangsung REAL DEFAULT 0,
    voucherAmount REAL DEFAULT 0,
    voucheredSales REAL DEFAULT 0,
    PRIMARY KEY (campaignId, periodKey)
)`;

const EXTRA_AD_COLS = [
    ['cpm', 'REAL DEFAULT 0'],
    ['modeBidding', "TEXT DEFAULT ''"],
    ['atc', 'INTEGER DEFAULT 0'],
    ['atcRate', 'REAL DEFAULT 0'],
    ['convRate', 'REAL DEFAULT 0'],
    ['omzetLangsung', 'REAL DEFAULT 0'],
    ['voucherAmount', 'REAL DEFAULT 0'],
    ['voucheredSales', 'REAL DEFAULT 0']
];

async function ensureAdCampaignsSchema(db) {
    await db.prepare(CREATE_AD_CAMPAIGNS_SQL).run();
    const info = await db.prepare('PRAGMA table_info(ad_campaigns)').all();
    const existingCols = new Set((info.results || []).map((c) => String(c.name || '').toLowerCase()));
    for (const [colName, colType] of EXTRA_AD_COLS) {
        if (existingCols.has(colName.toLowerCase())) continue;
        try {
            await db.prepare(`ALTER TABLE ad_campaigns ADD COLUMN ${colName} ${colType}`).run();
        } catch (err) {
            if (!/duplicate column/i.test(String(err?.message || ''))) {
                throw err;
            }
        }
    }
}

export async function onRequestOptions() {
    return new Response(null, { headers: corsHeaders() });
}

export async function onRequestPost({ request, env }) {
    const authFail = await requireAuth(request, env);
    if (authFail) return withCors(authFail);

    try {
        const body = await request.json();
        const db = env.DB;

        let ordersSaved = 0;
        let pencairanSaved = 0;
        let adCampaignsSaved = 0;
        let adSpendSaved = 0;
        let unclassifiedSaved = 0;
        let withdrawalsSaved = 0;
        let hppVersionSaved = 0;
        let hppSaved = false;
        let hppDeleted = false;
        let calcSessionSaved = false;

        // 1. Upsert Orders (parsial, tidak menghapus pesanan lama)
        if (Array.isArray(body.orders) && body.orders.length > 0) {
            const stmts = [];
            for (const o of body.orders) {
                if (!o || !o.noPesanan) continue;
                const noPesanan = String(o.noPesanan).trim();
                const itemsStr = JSON.stringify(Array.isArray(o.items) ? o.items : []);
                const omsetVal = (o.omset !== undefined && o.omset !== null && o.omset !== '')
                    ? String(o.omset)
                    : '';

                stmts.push(db.prepare(
                    `INSERT INTO orders (noPesanan, platform, namaToko, status, isCancelled, hasReturnSignal, resi, ekspedisi, timestamp, keterangan, omset, gmv, itemsJson)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(noPesanan) DO UPDATE SET
                        platform = COALESCE(NULLIF(excluded.platform, ''), orders.platform),
                        namaToko = COALESCE(NULLIF(excluded.namaToko, ''), orders.namaToko),
                        status = COALESCE(NULLIF(excluded.status, ''), orders.status),
                        isCancelled = excluded.isCancelled,
                        hasReturnSignal = CASE WHEN excluded.hasReturnSignal = 1 THEN 1 ELSE orders.hasReturnSignal END,
                        resi = COALESCE(NULLIF(excluded.resi, ''), orders.resi),
                        ekspedisi = COALESCE(NULLIF(excluded.ekspedisi, ''), orders.ekspedisi),
                        timestamp = CASE WHEN excluded.timestamp > 0 THEN excluded.timestamp ELSE orders.timestamp END,
                        keterangan = COALESCE(NULLIF(excluded.keterangan, ''), orders.keterangan),
                        omset = CASE WHEN excluded.omset != '' THEN excluded.omset ELSE orders.omset END,
                        gmv = CASE WHEN excluded.gmv > 0 THEN excluded.gmv ELSE orders.gmv END,
                        itemsJson = CASE WHEN excluded.itemsJson != '[]' AND excluded.itemsJson != '' THEN excluded.itemsJson ELSE orders.itemsJson END
                     WHERE
                        (excluded.status != '' AND orders.status != excluded.status) OR
                        orders.isCancelled != excluded.isCancelled OR
                        (excluded.hasReturnSignal = 1 AND orders.hasReturnSignal != 1) OR
                        (excluded.resi != '' AND orders.resi != excluded.resi) OR
                        (excluded.omset != '' AND orders.omset != excluded.omset) OR
                        (excluded.gmv > 0 AND orders.gmv != excluded.gmv) OR
                        (excluded.itemsJson != '[]' AND excluded.itemsJson != '' AND orders.itemsJson != excluded.itemsJson)`
                ).bind(
                    noPesanan,
                    o.platform || 'Shopee',
                    o.namaToko || '',
                    o.status || '',
                    o.isCancelled ? 1 : 0,
                    o.hasReturnSignal ? 1 : 0,
                    o.resi || '',
                    o.ekspedisi || '',
                    Number(o.timestamp) || 0,
                    o.keterangan || '',
                    omsetVal,
                    Number(o.gmv) || 0,
                    itemsStr
                ));

                // Hanya jalankan query sinkronisasi pencairan jika omset belum terisi (hemat row writes D1)
                if (omsetVal === '') {
                    stmts.push(db.prepare(
                        `UPDATE orders
                         SET omset = (SELECT CAST(omset AS TEXT) FROM pencairan WHERE pencairan.noPesanan = orders.noPesanan)
                         WHERE noPesanan = ? AND (omset = '' OR omset IS NULL)
                           AND EXISTS (SELECT 1 FROM pencairan WHERE pencairan.noPesanan = orders.noPesanan)`
                    ).bind(noPesanan));
                }

                ordersSaved++;
            }
            if (stmts.length > 0) await db.batch(stmts);
        }

        // 2. Upsert Pencairan (parsial, sekaligus isi omset pada pesanan yang sudah ada)
        if (Array.isArray(body.pencairan) && body.pencairan.length > 0) {
            const pStmts = [];
            for (const p of body.pencairan) {
                if (!p || !p.noPesanan || typeof p.omset !== 'number') continue;
                const noPesanan = String(p.noPesanan).trim();
                pStmts.push(db.prepare(
                    `INSERT INTO pencairan (noPesanan, omset, tanggal) VALUES (?,?,?)
                     ON CONFLICT(noPesanan) DO UPDATE SET
                        omset = excluded.omset,
                        tanggal = COALESCE(NULLIF(excluded.tanggal, ''), pencairan.tanggal)
                     WHERE pencairan.omset != excluded.omset
                        OR (excluded.tanggal != '' AND pencairan.tanggal != excluded.tanggal)`
                ).bind(noPesanan, p.omset, p.date || ''));

                pStmts.push(db.prepare(
                    `UPDATE orders SET omset = ? WHERE noPesanan = ? AND (omset IS NULL OR omset != ?)`
                ).bind(String(p.omset), noPesanan, String(p.omset)));

                pencairanSaved++;
            }
            if (pStmts.length > 0) await db.batch(pStmts);
        }

        // 3. Upsert Performa Kampanye Iklan (tabel ad_campaigns — termasuk metrik CSV Shopee Ads)
        if (Array.isArray(body.adCampaigns) && body.adCampaigns.length > 0) {
            const runAdUpsert = async () => {
                const aStmts = [];
                for (const c of body.adCampaigns) {
                    if (!c || !c.campaignId || !c.periodKey) continue;
                    const impresi = Number(c.impresi) || 0;
                    const biaya = Number(c.biaya) || 0;
                    const cpmVal = c.cpm !== undefined ? (Number(c.cpm) || 0) : (impresi > 0 ? (biaya / impresi) * 1000 : 0);
                    aStmts.push(db.prepare(
                        `INSERT INTO ad_campaigns (
                            campaignId, periodKey, platform, namaKampanye, jenisIklan, status,
                            itemId, sku, biaya, omzetIklan, roas, acos, impresi, klik, ctr, cpc, cpm,
                            konversi, itemTerjual, dailyBudget, startTime, endTime, updatedAt,
                            modeBidding, atc, atcRate, convRate, omzetLangsung, voucherAmount, voucheredSales
                         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(campaignId, periodKey) DO UPDATE SET
                            namaKampanye = excluded.namaKampanye,
                            jenisIklan = excluded.jenisIklan,
                            status = excluded.status,
                            itemId = COALESCE(NULLIF(excluded.itemId, ''), ad_campaigns.itemId),
                            sku = COALESCE(NULLIF(excluded.sku, ''), ad_campaigns.sku),
                            biaya = excluded.biaya,
                            omzetIklan = excluded.omzetIklan,
                            roas = excluded.roas,
                            acos = excluded.acos,
                            impresi = excluded.impresi,
                            klik = excluded.klik,
                            ctr = excluded.ctr,
                            cpc = excluded.cpc,
                            cpm = excluded.cpm,
                            konversi = excluded.konversi,
                            itemTerjual = excluded.itemTerjual,
                            dailyBudget = excluded.dailyBudget,
                            startTime = excluded.startTime,
                            endTime = excluded.endTime,
                            updatedAt = excluded.updatedAt,
                            modeBidding = COALESCE(NULLIF(excluded.modeBidding, ''), ad_campaigns.modeBidding),
                            atc = excluded.atc,
                            atcRate = excluded.atcRate,
                            convRate = excluded.convRate,
                            omzetLangsung = excluded.omzetLangsung,
                            voucherAmount = excluded.voucherAmount,
                            voucheredSales = excluded.voucheredSales
                         WHERE
                            ad_campaigns.biaya != excluded.biaya OR
                            ad_campaigns.omzetIklan != excluded.omzetIklan OR
                            ad_campaigns.impresi != excluded.impresi OR
                            ad_campaigns.klik != excluded.klik OR
                            ad_campaigns.konversi != excluded.konversi OR
                            ad_campaigns.voucherAmount != excluded.voucherAmount OR
                            ad_campaigns.status != excluded.status OR
                            ad_campaigns.atc != excluded.atc`
                    ).bind(
                        String(c.campaignId),
                        String(c.periodKey),
                        c.platform || 'Shopee',
                        c.namaKampanye || '',
                        c.jenisIklan || '',
                        c.status || '',
                        String(c.itemId || ''),
                        String(c.sku || ''),
                        biaya,
                        Number(c.omzetIklan) || 0,
                        Number(c.roas) || 0,
                        Number(c.acos) || 0,
                        impresi,
                        Number(c.klik) || 0,
                        Number(c.ctr) || 0,
                        Number(c.cpc) || 0,
                        cpmVal,
                        Number(c.konversi) || 0,
                        Number(c.itemTerjual) || 0,
                        Number(c.dailyBudget) || 0,
                        Number(c.startTime) || 0,
                        Number(c.endTime) || 0,
                        Number(c.updatedAt) || Date.now(),
                        String(c.modeBidding || ''),
                        Number(c.atc) || 0,
                        Number(c.atcRate) || 0,
                        Number(c.convRate) || 0,
                        Number(c.omzetLangsung) || 0,
                        Number(c.voucherAmount) || 0,
                        Number(c.voucheredSales) || 0
                    ));
                    adCampaignsSaved++;
                }
                for (let i = 0; i < aStmts.length; i += 200) {
                    await db.batch(aStmts.slice(i, i + 200));
                }
            };

            try {
                await runAdUpsert();
            } catch (err) {
                // Otomatis buat tabel / tambah kolom baru jika belum dijalankan di D1
                await ensureAdCampaignsSchema(db);
                adCampaignsSaved = 0;
                await runAdUpsert();
            }
        }

        // 4. Upsert adSpend (potong saldo / top-up iklan dari file pencairan)
        if (Array.isArray(body.adSpend) && body.adSpend.length > 0) {
            const adStmts = [];
            for (const e of body.adSpend) {
                if (!e || !e.platform || typeof e.amount !== 'number') continue;
                const ts = Number(e.timestamp) || 0;
                const key = e.key || `${e.platform}_${ts}_${e.amount}`;
                adStmts.push(db.prepare(
                    `INSERT INTO adspend (key, platform, amount, timestamp) VALUES (?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET amount = excluded.amount
                     WHERE adspend.amount != excluded.amount`
                ).bind(key, e.platform, e.amount, ts));
                adSpendSaved++;
            }
            if (adStmts.length > 0) await db.batch(adStmts);
        }

        // 5. Upsert unclassified (transaksi pencairan anomali/lainnya)
        if (Array.isArray(body.unclassified) && body.unclassified.length > 0) {
            const uStmts = [];
            for (const u of body.unclassified) {
                if (!u || typeof u.amount !== 'number') continue;
                const ts = Number(u.timestamp) || 0;
                const desc = u.description || '(tanpa keterangan)';
                const key = u.key || `${desc}_${ts}_${u.amount}`;
                uStmts.push(db.prepare(
                    `INSERT INTO unclassified (key, description, amount, timestamp) VALUES (?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET amount = excluded.amount
                     WHERE unclassified.amount != excluded.amount`
                ).bind(key, desc, u.amount, ts));
                unclassifiedSaved++;
            }
            if (uStmts.length > 0) await db.batch(uStmts);
        }

        // 5b. Upsert withdrawals (riwayat penarikan dana ke rekening bank)
        if (Array.isArray(body.withdrawals) && body.withdrawals.length > 0) {
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS withdrawals (
                    key TEXT PRIMARY KEY,
                    platform TEXT DEFAULT '',
                    refId TEXT DEFAULT '',
                    account TEXT DEFAULT '',
                    description TEXT DEFAULT '',
                    status TEXT DEFAULT '',
                    amount REAL DEFAULT 0,
                    timestamp INTEGER DEFAULT 0
                )`
            ).run();
            const wStmts = [];
            for (const w of body.withdrawals) {
                if (!w || typeof w.amount !== 'number') continue;
                const ts = Number(w.timestamp) || 0;
                const plat = w.platform || 'Tiktok';
                const refId = w.refId || '';
                const key = w.key || `${plat}_${refId || ts}_${w.amount}`;
                const st = w.status || '';
                const acc = w.account || '';
                const desc = w.description || 'Penarikan Dana';
                wStmts.push(db.prepare(
                    `INSERT INTO withdrawals (key, platform, refId, account, description, status, amount, timestamp)
                     VALUES (?,?,?,?,?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET
                        status = excluded.status,
                        amount = excluded.amount,
                        account = COALESCE(NULLIF(excluded.account, ''), withdrawals.account)
                     WHERE withdrawals.amount != excluded.amount OR withdrawals.status != excluded.status`
                ).bind(key, plat, refId, acc, desc, st, w.amount, ts));
                withdrawalsSaved++;
            }
            if (wStmts.length > 0) await db.batch(wStmts);
        }

        // 6. Upsert satu periode HPP (dari upload file HPP di ekstensi, dukung replaceAll)
        if (body.hppVersion && body.hppVersion.id && body.hppVersion.prices) {
            const hv = body.hppVersion;
            if (body.hppReplaceAll) {
                await db.prepare('DELETE FROM hpp_prices').run();
            }
            const hStmts = [];
            for (const [rawSku, rawHarga] of Object.entries(hv.prices)) {
                const skuClean = String(rawSku || '').trim().toUpperCase();
                const harga = Number(rawHarga);
                if (!skuClean || Number.isNaN(harga)) continue;
                hStmts.push(db.prepare(
                    `INSERT INTO hpp_prices (versionId, label, effectiveFrom, sku, harga)
                     VALUES (?,?,?,?,?)
                     ON CONFLICT(versionId, sku) DO UPDATE SET
                        harga = excluded.harga,
                        label = excluded.label,
                        effectiveFrom = excluded.effectiveFrom
                     WHERE hpp_prices.harga != excluded.harga`
                ).bind(String(hv.id), String(hv.label || 'Sinkron Ekstensi'), Number(hv.effectiveFrom) || 0, skuClean, harga));
                hppVersionSaved++;
            }
            for (let i = 0; i < hStmts.length; i += 200) {
                await db.batch(hStmts.slice(i, i + 200));
            }
        }

        // 7. Input cepat HPP per SKU dari ekstensi atau popup tag iklan
        if (body.hppQuickUpdate && body.hppQuickUpdate.sku && Number(body.hppQuickUpdate.harga) >= 0) {
            const skuClean = String(body.hppQuickUpdate.sku).trim().toUpperCase();
            const harga = Number(body.hppQuickUpdate.harga);
            if (skuClean) {
                const latest = await db.prepare(
                    `SELECT versionId, label, effectiveFrom FROM hpp_prices ORDER BY effectiveFrom DESC LIMIT 1`
                ).first();

                const versionId = latest?.versionId || 'v_ext_init';
                const label = latest?.label || 'Input Ekstensi';
                const effectiveFrom = latest?.effectiveFrom ?? 0;

                await db.prepare(
                    `INSERT INTO hpp_prices (versionId, label, effectiveFrom, sku, harga)
                     VALUES (?,?,?,?,?)
                     ON CONFLICT(versionId, sku) DO UPDATE SET harga = excluded.harga
                     WHERE hpp_prices.harga != excluded.harga`
                ).bind(versionId, label, effectiveFrom, skuClean, harga).run();
                hppSaved = true;
            }
        }

        // 8. Hapus SKU HPP dari ekstensi
        if (body.hppDeleteSku && body.hppDeleteSku.sku) {
            const skuClean = String(body.hppDeleteSku.sku).trim().toUpperCase();
            if (skuClean === '__ALL__') {
                await db.prepare('DELETE FROM hpp_prices').run();
                hppDeleted = true;
            } else if (skuClean) {
                await db.prepare('DELETE FROM hpp_prices WHERE UPPER(TRIM(sku)) = ?').bind(skuClean).run();
                hppDeleted = true;
            }
        }

        // 9. Sinkronisasi sesi checklist Kalkulator HPP Harian antar perangkat (HP, Dashboard, Ekstensi)
        if (body.calcSession && typeof body.calcSession === 'object') {
            await db.prepare(
                `CREATE TABLE IF NOT EXISTS calc_session (
                    id TEXT PRIMARY KEY,
                    dateStr TEXT DEFAULT '',
                    selectedJson TEXT DEFAULT '[]',
                    unmatchedJson TEXT DEFAULT '[]',
                    updatedAt INTEGER DEFAULT 0
                )`
            ).run();
            const cs = body.calcSession;
            const dateStr = String(cs.dateStr || '');
            const selectedJson = JSON.stringify(Array.isArray(cs.selectedIds) ? cs.selectedIds : []);
            const unmatchedJson = JSON.stringify(Array.isArray(cs.unmatchedList) ? cs.unmatchedList.slice(0, 200) : []);
            const updatedAt = Number(cs.updatedAt) || Date.now();
            await db.prepare(
                `INSERT INTO calc_session (id, dateStr, selectedJson, unmatchedJson, updatedAt)
                 VALUES ('daily', ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                    dateStr = excluded.dateStr,
                    selectedJson = excluded.selectedJson,
                    unmatchedJson = excluded.unmatchedJson,
                    updatedAt = excluded.updatedAt
                 WHERE excluded.updatedAt >= calc_session.updatedAt
                   AND (calc_session.selectedJson != excluded.selectedJson
                        OR calc_session.unmatchedJson != excluded.unmatchedJson
                        OR calc_session.dateStr != excluded.dateStr)`
            ).bind(dateStr, selectedJson, unmatchedJson, updatedAt).run();
            calcSessionSaved = true;
        }

        return withCors(json({
            success: true,
            ordersSaved,
            pencairanSaved,
            adCampaignsSaved,
            adSpendSaved,
            unclassifiedSaved,
            withdrawalsSaved,
            hppVersionSaved,
            hppSaved,
            hppDeleted,
            calcSessionSaved
        }));
    } catch (e) {
        return withCors(json({ error: 'Gagal sinkronisasi parsial: ' + e.message }, 500));
    }
}

function json(obj, status = 200) {
    return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });
}

function withCors(response) {
    const headers = new Headers(response.headers);
    Object.entries(corsHeaders()).forEach(([k, v]) => headers.set(k, v));
    return new Response(response.body, { status: response.status, headers });
}
