const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

let db = null;
const BATCH_SIZE = 500;
let customDbPath = null;

function setDbPath(p) {
    customDbPath = p;
}

function getDbPath() {
    if (customDbPath) return customDbPath;
    const { app } = require('electron');
    const userDataPath = app.getPath('userData');
    return path.join(userDataPath, 'gene_sequencing.db');
}

function initDatabase() {
    const dbPath = getDbPath();
    db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('cache_size = -20000');
    db.pragma('temp_store = MEMORY');
    db.pragma('mmap_size = 2147483648');

    db.exec(`
        CREATE TABLE IF NOT EXISTS samples (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            file_path TEXT NOT NULL,
            species TEXT,
            description TEXT,
            file_size INTEGER,
            record_count INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );

        CREATE TABLE IF NOT EXISTS sample_labels (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sample_id INTEGER NOT NULL,
            label_key TEXT NOT NULL,
            label_value TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE,
            UNIQUE(sample_id, label_key)
        );

        CREATE TABLE IF NOT EXISTS sequence_data (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sample_id INTEGER NOT NULL,
            header TEXT NOT NULL,
            sequence TEXT NOT NULL DEFAULT '',
            gc_content REAL,
            length INTEGER,
            base_a INTEGER DEFAULT 0,
            base_t INTEGER DEFAULT 0,
            base_g INTEGER DEFAULT 0,
            base_c INTEGER DEFAULT 0,
            base_n INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS variants (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sample_id INTEGER NOT NULL,
            position INTEGER NOT NULL,
            ref_base TEXT NOT NULL,
            alt_base TEXT NOT NULL,
            quality TEXT,
            filter TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (sample_id) REFERENCES samples(id) ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_sample_labels_sample ON sample_labels(sample_id);
        CREATE INDEX IF NOT EXISTS idx_sequence_data_sample ON sequence_data(sample_id);
        CREATE INDEX IF NOT EXISTS idx_variants_sample ON variants(sample_id);
    `);

    return db;
}

function getDatabase() {
    if (!db) initDatabase();
    return db;
}

function createSample(name, filePath, species, description) {
    const d = getDatabase();
    let fileSize = null;
    try { fileSize = fs.statSync(filePath).size; } catch {}

    const stmt = d.prepare(
        'INSERT INTO samples (name, file_path, species, description, file_size) VALUES (?, ?, ?, ?, ?)'
    );
    const result = stmt.run(name, filePath, species || null, description || null, fileSize);
    return result.lastInsertRowid;
}

function updateSampleRecordCount(sampleId, count) {
    const d = getDatabase();
    d.prepare('UPDATE samples SET record_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(count, sampleId);
}

function getSample(id) {
    const d = getDatabase();
    return d.prepare('SELECT * FROM samples WHERE id = ?').get(id);
}

function listSamples() {
    const d = getDatabase();
    return d.prepare(`
        SELECT s.*, 
               (SELECT COUNT(*) FROM sample_labels sl WHERE sl.sample_id = s.id) as label_count,
               (SELECT COUNT(*) FROM variants v WHERE v.sample_id = s.id) as variant_count
        FROM samples s 
        ORDER BY s.created_at DESC
    `).all();
}

function deleteSample(id) {
    const d = getDatabase();
    const transaction = d.transaction(() => {
        d.prepare('DELETE FROM sample_labels WHERE sample_id = ?').run(id);
        d.prepare('DELETE FROM sequence_data WHERE sample_id = ?').run(id);
        d.prepare('DELETE FROM variants WHERE sample_id = ?').run(id);
        d.prepare('DELETE FROM samples WHERE id = ?').run(id);
    });
    transaction();
}

function setLabel(sampleId, key, value) {
    const d = getDatabase();
    d.prepare('INSERT OR REPLACE INTO sample_labels (sample_id, label_key, label_value) VALUES (?, ?, ?)')
        .run(sampleId, key, value);
}

function batchSetLabels(sampleId, labels) {
    const d = getDatabase();
    const stmt = d.prepare('INSERT OR REPLACE INTO sample_labels (sample_id, label_key, label_value) VALUES (?, ?, ?)');
    const transaction = d.transaction((items) => {
        for (const [key, value] of items) {
            stmt.run(sampleId, key, value);
        }
    });
    transaction(labels);
}

function getLabels(sampleId) {
    const d = getDatabase();
    return d.prepare('SELECT * FROM sample_labels WHERE sample_id = ?').all(sampleId);
}

function deleteLabel(sampleId, key) {
    const d = getDatabase();
    d.prepare('DELETE FROM sample_labels WHERE sample_id = ? AND label_key = ?').run(sampleId, key);
}

function insertSequenceData(sampleId, header, sequence, gcContent, length) {
    const d = getDatabase();
    d.prepare(`
        INSERT INTO sequence_data (sample_id, header, sequence, gc_content, length)
        VALUES (?, ?, ?, ?, ?)
    `).run(sampleId, header, sequence, gcContent, length);
}

function batchInsertSequenceData(sampleId, records) {
    const d = getDatabase();
    const stmt = d.prepare(`
        INSERT INTO sequence_data (
            sample_id, header, gc_content, length, base_a, base_t, base_g, base_c, base_n
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const transaction = d.transaction((items) => {
        for (const r of items) {
            const bc = r.baseComposition || {};
            stmt.run(
                sampleId,
                r.header,
                r.gcContent,
                r.sequenceLength,
                bc.A || 0, bc.T || 0, bc.G || 0, bc.C || 0, bc.N || 0
            );
        }
    });
    transaction(records);
}

function getSequenceData(sampleId) {
    const d = getDatabase();
    return d.prepare('SELECT * FROM sequence_data WHERE sample_id = ?').all(sampleId);
}

function insertVariant(sampleId, position, refBase, altBase, quality, filter) {
    const d = getDatabase();
    d.prepare('INSERT INTO variants (sample_id, position, ref_base, alt_base, quality, filter) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sampleId, position, refBase, altBase, quality, filter);
}

function getVariants(sampleId) {
    const d = getDatabase();
    return d.prepare('SELECT * FROM variants WHERE sample_id = ?').all(sampleId);
}

function batchInsertVariants(sampleId, variants) {
    const d = getDatabase();
    const stmt = d.prepare('INSERT INTO variants (sample_id, position, ref_base, alt_base, quality, filter) VALUES (?, ?, ?, ?, ?, ?)');
    const transaction = d.transaction((items) => {
        for (const v of items) {
            stmt.run(sampleId, v.position, v.ref, v.alt, v.quality || '.', v.filter || 'PASS');
        }
    });

    for (let i = 0; i < variants.length; i += BATCH_SIZE) {
        const batch = variants.slice(i, i + BATCH_SIZE);
        transaction(batch);
    }
}

function getVariantStats(sampleId) {
    const d = getDatabase();
    const total = d.prepare('SELECT COUNT(*) as count FROM variants WHERE sample_id = ?').get(sampleId);
    const byType = d.prepare(`
        SELECT 
            CASE 
                WHEN LENGTH(ref_base) > 1 OR LENGTH(alt_base) > 1 THEN 'INDEL'
                ELSE 'SNP'
            END as type,
            COUNT(*) as count
        FROM variants 
        WHERE sample_id = ?
        GROUP BY type
    `).all(sampleId);
    const byBase = d.prepare(`
        SELECT ref_base, alt_base, COUNT(*) as count 
        FROM variants 
        WHERE sample_id = ? AND LENGTH(ref_base) = 1 AND LENGTH(alt_base) = 1
        GROUP BY ref_base, alt_base
    `).all(sampleId);
    return { total: total.count, byType, byBase };
}

function aggregateSampleStats(sampleId) {
    const d = getDatabase();
    const stats = d.prepare(`
        SELECT 
            SUM(length) as total_bases,
            AVG(gc_content) as avg_gc,
            SUM(base_a) as total_a,
            SUM(base_t) as total_t,
            SUM(base_g) as total_g,
            SUM(base_c) as total_c,
            SUM(base_n) as total_n,
            COUNT(*) as record_count
        FROM sequence_data 
        WHERE sample_id = ?
    `).get(sampleId);

    if (stats && stats.total_bases) {
        const labels = [
            ['total_bases', String(stats.total_bases)],
            ['avg_gc_content', String(stats.avg_gc)],
            ['base_A', String(stats.total_a)],
            ['base_T', String(stats.total_t)],
            ['base_G', String(stats.total_g)],
            ['base_C', String(stats.total_c)],
            ['base_N', String(stats.total_n)],
            ['record_count', String(stats.record_count)]
        ];
        batchSetLabels(sampleId, labels);
        updateSampleRecordCount(sampleId, stats.record_count);
    }

    return stats;
}

function vacuumDatabase() {
    const d = getDatabase();
    d.pragma('analysis_limit=400');
    d.exec('ANALYZE');
}

function closeDatabase() {
    if (db) {
        db.close();
        db = null;
    }
}

module.exports = {
    initDatabase,
    getDatabase,
    setDbPath,
    createSample,
    updateSampleRecordCount,
    getSample,
    listSamples,
    deleteSample,
    setLabel,
    batchSetLabels,
    getLabels,
    deleteLabel,
    insertSequenceData,
    batchInsertSequenceData,
    getSequenceData,
    insertVariant,
    getVariants,
    batchInsertVariants,
    getVariantStats,
    aggregateSampleStats,
    vacuumDatabase,
    BATCH_SIZE,
    closeDatabase
};
