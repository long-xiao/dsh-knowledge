import { DatabaseSync } from 'node:sqlite';
import { ftsTokens } from './tokenizer.js';
import { isHeadingLine } from './heading.js';
const SCHEMA_SCRIPT = `
CREATE TABLE IF NOT EXISTS docs (
  doc_row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL,
  doc_title TEXT NOT NULL,
  source_file TEXT NOT NULL,
  source_path TEXT NOT NULL,
  doc_hash TEXT NOT NULL,
  source_version TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  line_count INTEGER NOT NULL DEFAULT 0,
  body TEXT,
  fts_title TEXT,
  UNIQUE (doc_id, source_version)
);

`;
const INDEX_SCRIPT = `
CREATE INDEX IF NOT EXISTS idx_docs_doc_id_active ON docs(doc_id, is_active);
CREATE INDEX IF NOT EXISTS idx_line_text_doc ON line_text(doc_id, source_version);
CREATE INDEX IF NOT EXISTS idx_line_text_doc_line ON line_text(doc_id, line_number);
CREATE INDEX IF NOT EXISTS idx_line_text_doc_heading ON line_text(doc_id, is_heading, line_number);
CREATE INDEX IF NOT EXISTS idx_line_rowmap_doc ON line_rowmap(doc_id, source_version);
`;
const LINE_INDEX_SCRIPT = `
CREATE TABLE IF NOT EXISTS line_text (
  doc_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  line_number INTEGER NOT NULL,
  text TEXT NOT NULL,
  text_lower TEXT,
  is_heading INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (doc_id, source_version, line_number)
);

-- Explicit line_fts rowid -> (doc_id, line_number) map: survives incremental
-- deletes (rowid holes) where the old implicit rowid alignment would break.
CREATE TABLE IF NOT EXISTS line_rowmap (
  rowid INTEGER PRIMARY KEY,
  doc_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  line_number INTEGER NOT NULL
);

-- Contentful (not contentless): FTS5 contentless tables forbid DELETE, and
-- incremental rebuilds must delete stale doc rows by rowid.
CREATE VIRTUAL TABLE IF NOT EXISTS line_fts USING fts5(tokens);
`;
export function hasLineIndex(conn) {
    const row = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'line_text'").get();
    return row !== undefined;
}
function createDocFts(conn) {
    conn.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS doc_fts USING fts5(
      fts_title, body,
      content='docs',
      content_rowid='doc_row_id'
    )
  `);
}
export function openKbForWrite(dbPath) {
    const conn = new DatabaseSync(dbPath);
    conn.exec('PRAGMA journal_mode = WAL');
    conn.exec('PRAGMA synchronous = NORMAL');
    conn.exec('PRAGMA busy_timeout = 5000');
    conn.exec('PRAGMA temp_store = MEMORY');
    conn.exec('PRAGMA cache_size = -65536');
    conn.exec('PRAGMA mmap_size = 268435456');
    conn.exec(SCHEMA_SCRIPT);
    createDocFts(conn);
    conn.exec(LINE_INDEX_SCRIPT);
    ensureTextLowerColumn(conn);
    return conn;
}
function ensureTextLowerColumn(conn) {
    const cols = conn.prepare('PRAGMA table_info(line_text)').all();
    if (!cols.some((c)=>c.name === 'text_lower')) {
        conn.exec('ALTER TABLE line_text ADD COLUMN text_lower TEXT');
    }
}
export function deleteDoc(conn, docId) {
    conn.prepare('DELETE FROM line_rowmap WHERE doc_id = ?').run(docId);
    conn.prepare('DELETE FROM line_text WHERE doc_id = ?').run(docId);
    const rows = conn.prepare('SELECT doc_row_id FROM docs WHERE doc_id = ?').all(docId);
    const delFts = conn.prepare('DELETE FROM doc_fts WHERE rowid = ?');
    for (const r of rows)delFts.run(r.doc_row_id);
    conn.prepare('DELETE FROM docs WHERE doc_id = ?').run(docId);
}
export function writeDoc(conn, d) {
    const BATCH = 50_000;
    conn.exec('BEGIN');
    const insertDoc = conn.prepare(`
    INSERT INTO docs(
      doc_id, doc_title, source_file, source_path, doc_hash,
      source_version, is_active, line_count, body, fts_title
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
  `);
    const insertLineText = conn.prepare(`
    INSERT INTO line_text(doc_id, source_version, line_number, text, text_lower, is_heading)
    VALUES (?,?,?,?,?,?)
  `);
    const insertLineFts = conn.prepare('INSERT INTO line_fts(tokens) VALUES (?)');
    const insertRowmap = conn.prepare('INSERT INTO line_rowmap(rowid, doc_id, source_version, line_number) VALUES (?,?,?,?)');
    const lineCount = d.canonicalLineCount;
    insertDoc.run(d.docId, d.docTitle, d.sourceFile, d.sourcePath, d.docHash, d.sourceVersion, d.isActive ? 1 : 0, lineCount, d.body, ftsTokens(d.docTitle).join(' '));
    let pos = 0;
    let lineNum = 1;
    let sinceBatch = 0;
    for(;;){
        const nl = d.bodyText.indexOf('\n', pos);
        const rowText = nl === -1 ? d.bodyText.slice(pos) : d.bodyText.slice(pos, nl);
        insertLineText.run(d.docId, d.sourceVersion, lineNum, rowText, rowText.toLowerCase(), isHeadingLine(rowText) ? 1 : 0);
        const words = [
            ...new Set(rowText.toLowerCase().match(/[a-z]+/g) ?? [])
        ].join(' ');
        const info = insertLineFts.run(words);
        insertRowmap.run(Number(info.lastInsertRowid), d.docId, d.sourceVersion, lineNum);
        lineNum += 1;
        sinceBatch += 1;
        if (sinceBatch >= BATCH) {
            conn.exec('COMMIT');
            conn.exec('BEGIN');
            sinceBatch = 0;
        }
        if (nl === -1) break;
        pos = nl + 1;
    }
    const row = conn.prepare('SELECT doc_row_id FROM docs WHERE doc_id = ? AND source_version = ?').get(d.docId, d.sourceVersion);
    if (row) {
        const ftsTitle = ftsTokens(d.docTitle).join(' ');
        if (ftsTitle || d.body) {
            conn.prepare('INSERT INTO doc_fts(rowid, fts_title, body) VALUES (?,?,?)').run(row.doc_row_id, ftsTitle, d.body);
        }
    }
    conn.exec('COMMIT');
}
export function finalizeKb(conn) {
    conn.exec(INDEX_SCRIPT);
    conn.exec("INSERT INTO doc_fts(doc_fts) VALUES('optimize')");
}
