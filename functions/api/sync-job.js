// ============================================================
// GET  /api/sync-job -> ambil status job update pesanan terbaru
// POST /api/sync-job -> request / claim / progress / complete job
// Dipakai oleh Dashop HP (trigger manual) & ekstensi Chrome rumah (worker).
// ============================================================
import { requireAuth, corsHeaders } from '../_lib/auth.js';

const CREATE_SYNC_JOBS_SQL = `
CREATE TABLE IF NOT EXISTS sync_jobs (
    id TEXT PRIMARY KEY,
    status TEXT DEFAULT 'pending',
    platforms TEXT DEFAULT 'shopee,tiktok',
    requestedAt INTEGER DEFAULT 0,
    startedAt INTEGER DEFAULT 0,
    finishedAt INTEGER DEFAULT 0,
    message TEXT DEFAULT '',
    ordersSaved INTEGER DEFAULT 0,
    shopeeCount INTEGER DEFAULT 0,
    tiktokCount INTEGER DEFAULT 0
)`;

const COOLDOWN_MS = 60 * 1000; // minimal 1 menit antar request baru

async function ensureTable(db) {
    await db.prepare(CREATE_SYNC_JOBS_SQL).run();
}

export async function onRequestOptions() {
    return new Response(null, { headers: corsHeaders() });
}

export async function onRequestGet({ request, env }) {
    const authFail = await requireAuth(request, env);
    if (authFail) return withCors(authFail);

    try {
        const db = env.DB;
        let job = null;
        try {
            job = await db.prepare(
                `SELECT * FROM sync_jobs ORDER BY requestedAt DESC LIMIT 1`
            ).first();
        } catch (err) {
            if (String(err?.message || '').includes('no such table')) {
                await ensureTable(db);
            } else {
                throw err;
            }
        }
        return withCors(json({ job: job || null }));
    } catch (e) {
        return withCors(json({ error: 'Gagal membaca status sync: ' + e.message }, 500));
    }
}

export async function onRequestPost({ request, env }) {
    const authFail = await requireAuth(request, env);
    if (authFail) return withCors(authFail);

    try {
        const db = env.DB;
        await ensureTable(db);
        const body = await request.json();
        const action = String(body?.action || 'request');
        const now = Date.now();

        if (action === 'request') {
            const latest = await db.prepare(
                `SELECT * FROM sync_jobs ORDER BY requestedAt DESC LIMIT 1`
            ).first();

            // Jika masih ada job pending/running yang belum basi (15 menit), kembalikan job tsb
            if (latest && (latest.status === 'pending' || latest.status === 'running')) {
                const age = now - (Number(latest.requestedAt) || 0);
                if (age < 15 * 60 * 1000) {
                    return withCors(json({
                        ok: true,
                        reused: true,
                        job: latest,
                        message: 'Permintaan update sebelumnya masih diproses.'
                    }));
                }
            }

            if (latest && latest.status !== 'cancelled' && (now - (Number(latest.requestedAt) || 0)) < COOLDOWN_MS) {
                return withCors(json({
                    ok: false,
                    error: 'Tunggu sebentar (jeda minimal 1 menit) sebelum mengirim permintaan baru.',
                    job: latest
                }, 429));
            }

            const rawPlatforms = Array.isArray(body.platforms) ? body.platforms : ['shopee', 'tiktok'];
            const allowedSet = new Set(['shopee', 'tiktok', 'tiktok_saldo']);
            const allowed = rawPlatforms
                .map((p) => String(p).toLowerCase())
                .filter((p) => allowedSet.has(p));
            const platforms = allowed.length > 0 ? [...new Set(allowed)].join(',') : 'shopee,tiktok';

            const id = `job_${now}_${Math.random().toString(36).slice(2, 7)}`;
            await db.prepare(
                `INSERT INTO sync_jobs (id, status, platforms, requestedAt, message)
                 VALUES (?, 'pending', ?, ?, ?)`
            ).bind(id, platforms, now, 'Menunggu Chrome di PC rumah mengambil perintah...').run();

            const job = await db.prepare(`SELECT * FROM sync_jobs WHERE id = ?`).bind(id).first();
            return withCors(json({ ok: true, job }));
        }

        if (action === 'cancel') {
            if (body?.id) {
                await db.prepare(
                    `UPDATE sync_jobs
                     SET status = 'cancelled', finishedAt = ?, message = ?
                     WHERE id = ? AND status IN ('pending', 'running')`
                ).bind(now, 'Dibatalkan dari HP.', String(body.id)).run();
                const job = await db.prepare(`SELECT * FROM sync_jobs WHERE id = ?`).bind(String(body.id)).first();
                return withCors(json({ ok: true, job }));
            }
            await db.prepare(
                `UPDATE sync_jobs
                 SET status = 'cancelled', finishedAt = ?, message = ?
                 WHERE status IN ('pending', 'running')`
            ).bind(now, 'Dibatalkan dari HP.').run();
            const job = await db.prepare(`SELECT * FROM sync_jobs ORDER BY requestedAt DESC LIMIT 1`).first();
            return withCors(json({ ok: true, job }));
        }

        const jobId = String(body?.id || '');
        if (!jobId) {
            return withCors(json({ error: 'ID job wajib diisi.' }, 400));
        }

        if (action === 'claim') {
            await db.prepare(
                `UPDATE sync_jobs
                 SET status = 'running', startedAt = ?, message = ?
                 WHERE id = ? AND status = 'pending'`
            ).bind(now, String(body.message || 'Chrome rumah mulai memproses...'), jobId).run();
            const job = await db.prepare(`SELECT * FROM sync_jobs WHERE id = ?`).bind(jobId).first();
            return withCors(json({ ok: true, job }));
        }

        if (action === 'progress') {
            await db.prepare(
                `UPDATE sync_jobs SET message = ? WHERE id = ?`
            ).bind(String(body.message || ''), jobId).run();
            const job = await db.prepare(`SELECT * FROM sync_jobs WHERE id = ?`).bind(jobId).first();
            return withCors(json({ ok: true, job }));
        }

        if (action === 'complete') {
            const allowedStatus = ['done', 'needs_action', 'error'];
            const finalStatus = allowedStatus.includes(body.status) ? body.status : 'done';
            await db.prepare(
                `UPDATE sync_jobs
                 SET status = ?, finishedAt = ?, message = ?,
                     ordersSaved = ?, shopeeCount = ?, tiktokCount = ?
                 WHERE id = ?`
            ).bind(
                finalStatus,
                now,
                String(body.message || ''),
                Number(body.ordersSaved) || 0,
                Number(body.shopeeCount) || 0,
                Number(body.tiktokCount) || 0,
                jobId
            ).run();
            const job = await db.prepare(`SELECT * FROM sync_jobs WHERE id = ?`).bind(jobId).first();
            return withCors(json({ ok: true, job }));
        }

        return withCors(json({ error: 'Action tidak dikenal: ' + action }, 400));
    } catch (e) {
        return withCors(json({ error: 'Gagal memproses sync job: ' + e.message }, 500));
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
