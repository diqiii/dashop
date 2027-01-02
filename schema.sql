-- ============================================================
-- Skema Database D1 — Dashboard Penjualan & Analitik Toko
-- ============================================================
-- Cara pakai: jalankan file ini SEKALI lewat wrangler untuk bikin semua tabel:
--   wrangler d1 execute NAMA_DATABASE --remote --file=schema.sql
-- ATAU tanpa terminal: Cloudflare dashboard -> D1 -> pilih database -> tab "Console" ->
-- paste isi file ini -> Execute. Aman dijalankan ulang (semua pakai IF NOT EXISTS).
-- ============================================================

CREATE TABLE IF NOT EXISTS orders (
    noPesanan TEXT PRIMARY KEY,
    platform TEXT,
    namaToko TEXT,
    status TEXT,
    isCancelled INTEGER DEFAULT 0,
    hasReturnSignal INTEGER DEFAULT 0,
    resi TEXT,
    ekspedisi TEXT,
    timestamp INTEGER,
    keterangan TEXT,
    omset TEXT,          -- disimpan sebagai TEXT karena bisa berupa "" (belum cair) atau angka
    gmv REAL DEFAULT 0,
    itemsJson TEXT        -- array item [{sku, namaProduk, jumlah}] disimpan sebagai JSON string
);

CREATE TABLE IF NOT EXISTS adspend (
    key TEXT PRIMARY KEY,  -- format: platform_timestamp_amount (dedup key)
    platform TEXT,
    amount REAL,
    timestamp INTEGER
);

CREATE TABLE IF NOT EXISTS unclassified (
    key TEXT PRIMARY KEY,  -- format: description_timestamp_amount (dedup key)
    description TEXT,
    amount REAL,
    timestamp INTEGER
);

CREATE TABLE IF NOT EXISTS withdrawals (
    key TEXT PRIMARY KEY,
    platform TEXT DEFAULT '',
    refId TEXT DEFAULT '',
    account TEXT DEFAULT '',
    description TEXT DEFAULT '',
    status TEXT DEFAULT '',
    amount REAL DEFAULT 0,
    timestamp INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hpp_prices (
    versionId TEXT,
    label TEXT,
    effectiveFrom INTEGER,
    sku TEXT,
    harga REAL,
    PRIMARY KEY (versionId, sku)
);

CREATE TABLE IF NOT EXISTS sku_override (
    key TEXT PRIMARY KEY,  -- format: noPesanan||namaProduk
    sku TEXT
);

CREATE TABLE IF NOT EXISTS retur_confirm (
    noPesanan TEXT PRIMARY KEY,
    confirmed INTEGER DEFAULT 0
);

-- Pencairan per-order dari file pencairan (Shopee/TikTok), disimpan TERPISAH dari pesanan supaya
-- file pencairan boleh diupload sebelum file pesanannya ada. Satu baris per No. Pesanan.
CREATE TABLE IF NOT EXISTS pencairan (
    noPesanan TEXT PRIMARY KEY,
    omset REAL,           -- total pencairan untuk order ini
    tanggal TEXT          -- tanggal transaksi pencairan (teks apa adanya dari file)
);

CREATE INDEX IF NOT EXISTS idx_orders_timestamp ON orders(timestamp);
CREATE INDEX IF NOT EXISTS idx_adspend_timestamp ON adspend(timestamp);

-- Performa kampanye iklan dari ekstensi (terpisah dari tabel adspend top-up saldo)
CREATE TABLE IF NOT EXISTS ad_campaigns (
    campaignId TEXT,
    periodKey TEXT,         -- format: YYYY-MM-DD_YYYY-MM-DD (rentang tanggal laporan)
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
);

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_period ON ad_campaigns(periodKey);

-- Antrean remote sync pesanan dari HP (Dashop) ke ekstensi Chrome rumah
CREATE TABLE IF NOT EXISTS sync_jobs (
    id TEXT PRIMARY KEY,
    status TEXT DEFAULT 'pending', -- pending | running | done | needs_action | error
    platforms TEXT DEFAULT 'shopee,tiktok',
    requestedAt INTEGER DEFAULT 0,
    startedAt INTEGER DEFAULT 0,
    finishedAt INTEGER DEFAULT 0,
    message TEXT DEFAULT '',
    ordersSaved INTEGER DEFAULT 0,
    shopeeCount INTEGER DEFAULT 0,
    tiktokCount INTEGER DEFAULT 0
);

-- Sesi checklist harian Kalkulator HPP lintas perangkat (HP, Dashboard Web, Ekstensi Chrome)
CREATE TABLE IF NOT EXISTS calc_session (
    id TEXT PRIMARY KEY,
    dateStr TEXT DEFAULT '',
    selectedJson TEXT DEFAULT '[]',
    unmatchedJson TEXT DEFAULT '[]',
    updatedAt INTEGER DEFAULT 0
);
