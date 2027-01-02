// ============================================================
// GET  /api/data  (header: Authorization: Bearer <token>) -> ambil semua data
// POST /api/data  (header: Authorization: Bearer <token>) -> simpan perubahan (Smart Diff/Upsert)
// Membandingkan data masuk dengan isi D1 saat ini sehingga hanya baris yang baru,
// berubah, atau benar-benar dihapus saja yang ditulis (hemat >95% row writes D1).
// ============================================================
import { requireAuth, corsHeaders } from '../_lib/auth.js';

export async function onRequestOptions() {
    return new Response(null, { headers: corsHeaders() });
}

export async function onRequestGet({ request, env }) {
    const authFail = await requireAuth(request, env);
    if (authFail) return withCors(authFail);

    try {
        const db = env.DB;

        const orderRows = await db.prepare('SELECT * FROM orders').all();
        let orders = {};
        for (const r of orderRows.results) {
            orders[r.noPesanan] = {
                noPesanan: r.noPesanan,
                platform: r.platform,
                namaToko: r.namaToko || '',
                status: r.status,
                isCancelled: !!r.isCancelled,
                hasReturnSignal: !!r.hasReturnSignal,
                resi: r.resi || '',
                ekspedisi: r.ekspedisi || '',
                timestamp: r.timestamp,
                keterangan: r.keterangan || '',
                omset: r.omset === '' || r.omset === null ? '' : Number(r.omset),
                gmv: r.gmv || 0,
                items: r.itemsJson ? JSON.parse(r.itemsJson) : []
            };
        }

        const adRows = await db.prepare('SELECT * FROM adspend').all();
        let adSpend = {};
        for (const r of adRows.results) adSpend[r.key] = { platform: r.platform, amount: r.amount, timestamp: r.timestamp };

        const unclassRows = await db.prepare('SELECT * FROM unclassified').all();
        let unclassified = {};
        for (const r of unclassRows.results) unclassified[r.key] = { description: r.description, amount: r.amount, timestamp: r.timestamp };

        const hppRows = await db.prepare('SELECT * FROM hpp_prices').all();
        let hppMap = {};
        for (const r of hppRows.results) {
            if (!hppMap[r.versionId]) hppMap[r.versionId] = { id: r.versionId, label: r.label, effectiveFrom: r.effectiveFrom, prices: {} };
            hppMap[r.versionId].prices[r.sku] = r.harga;
        }
        let hppVersions = Object.values(hppMap);

        const skuOvRows = await db.prepare('SELECT * FROM sku_override').all();
        let skuOverrides = {};
        for (const r of skuOvRows.results) skuOverrides[r.key] = r.sku;

        const returRows = await db.prepare('SELECT * FROM retur_confirm').all();
        let returConfirmations = {};
        for (const r of returRows.results) returConfirmations[r.noPesanan] = !!r.confirmed;

        let pencairan = {};
        try {
            const pRows = await db.prepare('SELECT * FROM pencairan').all();
            for (const r of pRows.results) pencairan[r.noPesanan] = { omset: r.omset, date: r.tanggal || '' };
        } catch (e) { /* tabel pencairan belum ada */ }

        let adCampaigns = [];
        try {
            const cRows = await db.prepare('SELECT * FROM ad_campaigns ORDER BY updatedAt DESC').all();
            adCampaigns = cRows.results || [];
        } catch (e) { /* tabel ad_campaigns belum dibuat */ }

        let withdrawals = {};
        try {
            const wRows = await db.prepare('SELECT * FROM withdrawals').all();
            for (const r of (wRows.results || [])) {
                withdrawals[r.key] = {
                    key: r.key,
                    platform: r.platform || '',
                    refId: r.refId || '',
                    account: r.account || '',
                    description: r.description || '',
                    status: r.status || '',
                    amount: r.amount || 0,
                    timestamp: r.timestamp || 0
                };
            }
        } catch (e) { /* tabel withdrawals belum dibuat */ }

        let calcSession = null;
        try {
            const csRow = await db.prepare(`SELECT * FROM calc_session WHERE id = 'daily'`).first();
            if (csRow) {
                calcSession = {
                    dateStr: csRow.dateStr || '',
                    selectedIds: csRow.selectedJson ? JSON.parse(csRow.selectedJson) : [],
                    unmatchedList: csRow.unmatchedJson ? JSON.parse(csRow.unmatchedJson) : [],
                    updatedAt: Number(csRow.updatedAt) || 0
                };
            }
        } catch (e) { /* tabel calc_session belum dibuat */ }

        return withCors(json({ orders, adSpend, unclassified, withdrawals, pencairan, hppVersions, skuOverrides, returConfirmations, adCampaigns, calcSession }));
    } catch (e) {
        return withCors(json({ error: 'Gagal mengambil data: ' + e.message }, 500));
    }
}

async function runBatched(db, stmts, chunkSize = 400) {
    for (let i = 0; i < stmts.length; i += chunkSize) {
        await db.batch(stmts.slice(i, i + chunkSize));
    }
}

export async function onRequestPost({ request, env }) {
    const authFail = await requireAuth(request, env);
    if (authFail) return withCors(authFail);

    try {
        const data = await request.json();
        const db = env.DB;
        const statements = [];

        // 1. Smart Diff Orders (hanya INSERT/UPDATE/DELETE baris yang benar-benar berubah)
        const existingOrders = new Map();
        const curOrderRows = await db.prepare('SELECT * FROM orders').all();
        for (const r of (curOrderRows.results || [])) existingOrders.set(r.noPesanan, r);

        const incomingOrders = data.orders && typeof data.orders === 'object' ? data.orders : {};
        const seenOrderIds = new Set();

        for (const o of Object.values(incomingOrders)) {
            if (!o || !o.noPesanan) continue;
            const id = String(o.noPesanan);
            seenOrderIds.add(id);

            const row = {
                platform: o.platform || '',
                namaToko: o.namaToko || '',
                status: o.status || '',
                isCancelled: o.isCancelled ? 1 : 0,
                hasReturnSignal: o.hasReturnSignal ? 1 : 0,
                resi: o.resi || '',
                ekspedisi: o.ekspedisi || '',
                timestamp: Number(o.timestamp) || 0,
                keterangan: o.keterangan || '',
                omset: (o.omset === undefined || o.omset === null) ? '' : String(o.omset),
                gmv: Number(o.gmv) || 0,
                itemsJson: JSON.stringify(Array.isArray(o.items) ? o.items : [])
            };

            const cur = existingOrders.get(id);
            const changed = !cur ||
                (cur.platform || '') !== row.platform ||
                (cur.namaToko || '') !== row.namaToko ||
                (cur.status || '') !== row.status ||
                Number(cur.isCancelled || 0) !== row.isCancelled ||
                Number(cur.hasReturnSignal || 0) !== row.hasReturnSignal ||
                (cur.resi || '') !== row.resi ||
                (cur.ekspedisi || '') !== row.ekspedisi ||
                Number(cur.timestamp || 0) !== row.timestamp ||
                (cur.keterangan || '') !== row.keterangan ||
                String(cur.omset ?? '') !== row.omset ||
                Number(cur.gmv || 0) !== row.gmv ||
                (cur.itemsJson || '[]') !== row.itemsJson;

            if (changed) {
                statements.push(db.prepare(
                    `INSERT INTO orders (noPesanan, platform, namaToko, status, isCancelled, hasReturnSignal, resi, ekspedisi, timestamp, keterangan, omset, gmv, itemsJson)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                     ON CONFLICT(noPesanan) DO UPDATE SET
                        platform = excluded.platform,
                        namaToko = excluded.namaToko,
                        status = excluded.status,
                        isCancelled = excluded.isCancelled,
                        hasReturnSignal = excluded.hasReturnSignal,
                        resi = excluded.resi,
                        ekspedisi = excluded.ekspedisi,
                        timestamp = excluded.timestamp,
                        keterangan = excluded.keterangan,
                        omset = excluded.omset,
                        gmv = excluded.gmv,
                        itemsJson = excluded.itemsJson`
                ).bind(
                    id, row.platform, row.namaToko, row.status,
                    row.isCancelled, row.hasReturnSignal, row.resi, row.ekspedisi,
                    row.timestamp, row.keterangan, row.omset, row.gmv, row.itemsJson
                ));
            }
        }
        for (const oldId of existingOrders.keys()) {
            if (!seenOrderIds.has(oldId)) {
                statements.push(db.prepare('DELETE FROM orders WHERE noPesanan = ?').bind(oldId));
            }
        }

        // 2. Smart Diff AdSpend
        const existingAd = new Map();
        const curAdRows = await db.prepare('SELECT * FROM adspend').all();
        for (const r of (curAdRows.results || [])) existingAd.set(r.key, r);
        const incomingAd = data.adSpend && typeof data.adSpend === 'object' ? data.adSpend : {};
        const seenAd = new Set();
        for (const key of Object.keys(incomingAd)) {
            const e = incomingAd[key];
            if (!e) continue;
            seenAd.add(key);
            const cur = existingAd.get(key);
            if (!cur || cur.platform !== (e.platform || '') || Number(cur.amount) !== Number(e.amount) || Number(cur.timestamp) !== Number(e.timestamp)) {
                statements.push(db.prepare(
                    `INSERT INTO adspend (key, platform, amount, timestamp) VALUES (?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET platform = excluded.platform, amount = excluded.amount, timestamp = excluded.timestamp`
                ).bind(key, e.platform || '', Number(e.amount) || 0, Number(e.timestamp) || 0));
            }
        }
        for (const oldKey of existingAd.keys()) {
            if (!seenAd.has(oldKey)) statements.push(db.prepare('DELETE FROM adspend WHERE key = ?').bind(oldKey));
        }

        // 3. Smart Diff Unclassified
        const existingUnc = new Map();
        const curUncRows = await db.prepare('SELECT * FROM unclassified').all();
        for (const r of (curUncRows.results || [])) existingUnc.set(r.key, r);
        const incomingUnc = data.unclassified && typeof data.unclassified === 'object' ? data.unclassified : {};
        const seenUnc = new Set();
        for (const key of Object.keys(incomingUnc)) {
            const e = incomingUnc[key];
            if (!e) continue;
            seenUnc.add(key);
            const cur = existingUnc.get(key);
            if (!cur || (cur.description || '') !== (e.description || '') || Number(cur.amount) !== Number(e.amount) || Number(cur.timestamp) !== Number(e.timestamp)) {
                statements.push(db.prepare(
                    `INSERT INTO unclassified (key, description, amount, timestamp) VALUES (?,?,?,?)
                     ON CONFLICT(key) DO UPDATE SET description = excluded.description, amount = excluded.amount, timestamp = excluded.timestamp`
                ).bind(key, e.description || '', Number(e.amount) || 0, Number(e.timestamp) || 0));
            }
        }
        for (const oldKey of existingUnc.keys()) {
            if (!seenUnc.has(oldKey)) statements.push(db.prepare('DELETE FROM unclassified WHERE key = ?').bind(oldKey));
        }

        // 4. Smart Diff HPP Prices
        const existingHpp = new Map();
        const curHppRows = await db.prepare('SELECT * FROM hpp_prices').all();
        for (const r of (curHppRows.results || [])) existingHpp.set(`${r.versionId}||${r.sku}`, r);
        const seenHpp = new Set();
        for (const v of (data.hppVersions || [])) {
            for (const sku of Object.keys(v.prices || {})) {
                const ck = `${v.id}||${sku}`;
                seenHpp.add(ck);
                const cur = existingHpp.get(ck);
                const harga = Number(v.prices[sku]);
                const eff = Number(v.effectiveFrom) || 0;
                if (!cur || (cur.label || '') !== (v.label || '') || Number(cur.effectiveFrom || 0) !== eff || Number(cur.harga) !== harga) {
                    statements.push(db.prepare(
                        `INSERT INTO hpp_prices (versionId, label, effectiveFrom, sku, harga) VALUES (?,?,?,?,?)
                         ON CONFLICT(versionId, sku) DO UPDATE SET label = excluded.label, effectiveFrom = excluded.effectiveFrom, harga = excluded.harga`
                    ).bind(v.id, v.label || '', eff, sku, harga));
                }
            }
        }
        for (const [ck, cur] of existingHpp.entries()) {
            if (!seenHpp.has(ck)) {
                statements.push(db.prepare('DELETE FROM hpp_prices WHERE versionId = ? AND sku = ?').bind(cur.versionId, cur.sku));
            }
        }

        // 5. Smart Diff SKU Override
        const existingOv = new Map();
        const curOvRows = await db.prepare('SELECT * FROM sku_override').all();
        for (const r of (curOvRows.results || [])) existingOv.set(r.key, r.sku);
        const incomingOv = data.skuOverrides && typeof data.skuOverrides === 'object' ? data.skuOverrides : {};
        const seenOv = new Set();
        for (const key of Object.keys(incomingOv)) {
            seenOv.add(key);
            if (existingOv.get(key) !== incomingOv[key]) {
                statements.push(db.prepare(
                    `INSERT INTO sku_override (key, sku) VALUES (?,?)
                     ON CONFLICT(key) DO UPDATE SET sku = excluded.sku`
                ).bind(key, incomingOv[key]));
            }
        }
        for (const oldKey of existingOv.keys()) {
            if (!seenOv.has(oldKey)) statements.push(db.prepare('DELETE FROM sku_override WHERE key = ?').bind(oldKey));
        }

        // 6. Smart Diff Retur Confirm
        const existingRet = new Map();
        const curRetRows = await db.prepare('SELECT * FROM retur_confirm').all();
        for (const r of (curRetRows.results || [])) existingRet.set(r.noPesanan, Number(r.confirmed || 0));
        const incomingRet = data.returConfirmations && typeof data.returConfirmations === 'object' ? data.returConfirmations : {};
        const seenRet = new Set();
        for (const key of Object.keys(incomingRet)) {
            seenRet.add(key);
            const val = incomingRet[key] ? 1 : 0;
            if (existingRet.get(key) !== val) {
                statements.push(db.prepare(
                    `INSERT INTO retur_confirm (noPesanan, confirmed) VALUES (?,?)
                     ON CONFLICT(noPesanan) DO UPDATE SET confirmed = excluded.confirmed`
                ).bind(key, val));
            }
        }
        for (const oldKey of existingRet.keys()) {
            if (!seenRet.has(oldKey)) statements.push(db.prepare('DELETE FROM retur_confirm WHERE noPesanan = ?').bind(oldKey));
        }

        if (statements.length > 0) {
            await runBatched(db, statements);
        }

        // 7. Smart Diff Pencairan (batch terpisah + try/catch untuk kompatibilitas tabel)
        let pencairanSaved = null;
        let pencairanWrites = 0;
        if (data.pencairan && typeof data.pencairan === 'object') {
            try {
                const existingP = new Map();
                const curPRows = await db.prepare('SELECT * FROM pencairan').all();
                for (const r of (curPRows.results || [])) existingP.set(r.noPesanan, r);
                const pStatements = [];
                const seenP = new Set();
                for (const key of Object.keys(data.pencairan)) {
                    const p = data.pencairan[key];
                    if (!p || typeof p.omset !== 'number') continue;
                    seenP.add(key);
                    const cur = existingP.get(key);
                    const tgl = p.date || '';
                    if (!cur || Number(cur.omset) !== p.omset || (cur.tanggal || '') !== tgl) {
                        pStatements.push(db.prepare(
                            `INSERT INTO pencairan (noPesanan, omset, tanggal) VALUES (?,?,?)
                             ON CONFLICT(noPesanan) DO UPDATE SET omset = excluded.omset, tanggal = excluded.tanggal`
                        ).bind(key, p.omset, tgl));
                    }
                }
                for (const oldKey of existingP.keys()) {
                    if (!seenP.has(oldKey)) pStatements.push(db.prepare('DELETE FROM pencairan WHERE noPesanan = ?').bind(oldKey));
                }
                if (pStatements.length > 0) {
                    await runBatched(db, pStatements);
                    pencairanWrites = pStatements.length;
                }
                pencairanSaved = true;
            } catch (e) {
                pencairanSaved = false;
            }
        }

        // 8. Smart Diff Withdrawals (batch terpisah + auto-create tabel)
        let withdrawalsWrites = 0;
        if (data.withdrawals && typeof data.withdrawals === 'object') {
            try {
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
                const existingW = new Map();
                const curWRows = await db.prepare('SELECT * FROM withdrawals').all();
                for (const r of (curWRows.results || [])) existingW.set(r.key, r);
                const wStatements = [];
                const seenW = new Set();
                for (const key of Object.keys(data.withdrawals)) {
                    const w = data.withdrawals[key];
                    if (!w || typeof w.amount !== 'number') continue;
                    seenW.add(key);
                    const cur = existingW.get(key);
                    const st = w.status || '';
                    if (!cur || Number(cur.amount) !== w.amount || (cur.status || '') !== st) {
                        wStatements.push(db.prepare(
                            `INSERT INTO withdrawals (key, platform, refId, account, description, status, amount, timestamp)
                             VALUES (?,?,?,?,?,?,?,?)
                             ON CONFLICT(key) DO UPDATE SET
                                status = excluded.status,
                                amount = excluded.amount,
                                account = COALESCE(NULLIF(excluded.account, ''), withdrawals.account)`
                        ).bind(
                            key,
                            w.platform || '',
                            w.refId || '',
                            w.account || '',
                            w.description || 'Penarikan Dana',
                            st,
                            w.amount,
                            Number(w.timestamp) || 0
                        ));
                    }
                }
                for (const oldKey of existingW.keys()) {
                    if (!seenW.has(oldKey)) wStatements.push(db.prepare('DELETE FROM withdrawals WHERE key = ?').bind(oldKey));
                }
                if (wStatements.length > 0) {
                    await runBatched(db, wStatements);
                    withdrawalsWrites = wStatements.length;
                }
            } catch (e) { /* abaikan bila tabel belum siap */ }
        }

        return withCors(json({
            success: true,
            ordersCount: Object.keys(incomingOrders).length,
            pencairanSaved,
            writesExecuted: statements.length + pencairanWrites + withdrawalsWrites
        }));
    } catch (e) {
        return withCors(json({ error: 'Gagal menyimpan data: ' + e.message }, 500));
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
