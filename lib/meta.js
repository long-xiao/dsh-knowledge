import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseFrontmatter } from './tokenizer.js';
const SIDECAR_FILENAME = 'doc_meta.json';
const MANIFEST_FILENAME = 'manifest.json';
const MAX_FRONTMATTER_BYTES = 8192;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const UNTRUSTED_PATH_SEGMENTS = [
    '/sources/',
    '/inbox/'
];
const UNTRUSTED_ID_PREFIX = 'source-';
function sidecarPath(packRoot) {
    return join(packRoot, SIDECAR_FILENAME);
}
function normalizePathForMarkers(p) {
    return '/' + p.replaceAll('\\', '/').toLowerCase().replace(/^\/+/, '');
}
export function inferTrust(docId, sourcePath) {
    if (sourcePath !== undefined && sourcePath.length > 0) {
        const p = normalizePathForMarkers(sourcePath);
        for (const marker of UNTRUSTED_PATH_SEGMENTS){
            if (p.includes(marker)) return 'untrusted';
        }
    }
    return docId.toLowerCase().startsWith(UNTRUSTED_ID_PREFIX) ? 'untrusted' : 'trusted';
}
function trustFromFrontmatter(fm) {
    const value = fm.trust?.trim().toLowerCase();
    if (value === 'trusted') return 'trusted';
    if (value === 'untrusted') return 'untrusted';
    return null;
}
function pickString(fm, keys) {
    for (const key of keys){
        const value = fm[key]?.trim();
        if (value !== undefined && value.length > 0) return value;
    }
    return undefined;
}
function readSourceFrontmatter(path) {
    let fd;
    try {
        const st = statSync(path);
        if (!st.isFile() || st.size === 0 || st.size > MAX_SOURCE_BYTES) return {};
        const length = Math.min(MAX_FRONTMATTER_BYTES, st.size);
        const buffer = Buffer.alloc(length);
        fd = openSync(path, 'r');
        const bytesRead = readSync(fd, buffer, 0, length, 0);
        const head = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
        return parseFrontmatter(head);
    } catch  {
        return {};
    } finally{
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch  {}
        }
    }
}
function asString(value) {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}
function asTrust(value) {
    return typeof value === 'string' && value.trim().toLowerCase() === 'untrusted' ? 'untrusted' : 'trusted';
}
function normalizeEntry(key, value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value;
    const docId = asString(raw.docId) ?? asString(raw.doc_id) ?? (key.length > 0 ? key : undefined);
    if (docId === undefined) return null;
    const entry = {
        docId,
        trust: asTrust(raw.trust),
        capturedAt: asString(raw.capturedAt) ?? asString(raw.captured_at) ?? new Date().toISOString()
    };
    const kind = asString(raw.kind);
    if (kind !== undefined) entry.kind = kind;
    const sourceUrl = asString(raw.sourceUrl) ?? asString(raw.source_url) ?? asString(raw.url);
    if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl;
    const supersedes = asString(raw.supersedes);
    if (supersedes !== undefined) entry.supersedes = supersedes;
    return entry;
}
function readSidecar(packRoot) {
    let raw;
    try {
        raw = readFileSync(sidecarPath(packRoot), 'utf8');
    } catch  {
        return {};
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch  {
        return {};
    }
    if (Array.isArray(parsed)) {
        const out = {};
        for (const item of parsed){
            if (item === null || typeof item !== 'object') continue;
            const id = asString(item.docId) ?? asString(item.doc_id);
            if (id !== undefined) out[id] = item;
        }
        return out;
    }
    if (parsed !== null && typeof parsed === 'object') {
        const entries = parsed.entries;
        if (entries !== null && typeof entries === 'object' && !Array.isArray(entries)) {
            return entries;
        }
        return parsed;
    }
    return {};
}
function readManifestDocs(packRoot) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8'));
    } catch  {
        return [];
    }
    if (parsed === null || typeof parsed !== 'object') return [];
    const manifest = parsed;
    const generatedAt = asString(manifest.generated_at);
    const docs = manifest.docs;
    if (!Array.isArray(docs)) return [];
    const out = [];
    for (const item of docs){
        if (item === null || typeof item !== 'object') continue;
        const raw = item;
        const docId = asString(raw.doc_id) ?? asString(raw.docId);
        if (docId === undefined) continue;
        const sourcePath = asString(raw.source_path) ?? asString(raw.sourcePath);
        out.push(sourcePath !== undefined ? {
            docId,
            sourcePath,
            generatedAt
        } : {
            docId,
            generatedAt
        });
    }
    return out;
}
function synthesizeEntry(doc) {
    const fm = doc.sourcePath !== undefined ? readSourceFrontmatter(doc.sourcePath) : {};
    const trust = trustFromFrontmatter(fm) ?? inferTrust(doc.docId, doc.sourcePath);
    const entry = {
        docId: doc.docId,
        trust,
        capturedAt: pickString(fm, [
            'captured_at',
            'capturedAt'
        ]) ?? doc.generatedAt ?? new Date().toISOString()
    };
    const kind = pickString(fm, [
        'kind'
    ]);
    if (kind !== undefined) entry.kind = kind;
    const sourceUrl = pickString(fm, [
        'source_url',
        'sourceUrl',
        'url'
    ]);
    if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl;
    const supersedes = pickString(fm, [
        'supersedes'
    ]);
    if (supersedes !== undefined) entry.supersedes = supersedes;
    return entry;
}
export function loadMeta(packRoot) {
    const out = {};
    for (const [key, value] of Object.entries(readSidecar(packRoot))){
        const entry = normalizeEntry(key, value);
        if (entry !== null) out[entry.docId] = entry;
    }
    for (const doc of readManifestDocs(packRoot)){
        if (out[doc.docId] !== undefined) continue;
        out[doc.docId] = synthesizeEntry(doc);
    }
    return out;
}
export function saveMeta(packRoot, m) {
    const entries = {};
    for (const key of Object.keys(m).sort()){
        const value = m[key];
        const entry = value !== null && typeof value === 'object' ? normalizeEntry(key, value) : null;
        if (entry !== null) entries[entry.docId] = entry;
    }
    const target = sidecarPath(packRoot);
    mkdirSync(packRoot, {
        recursive: true
    });
    const tmp = join(packRoot, '.' + SIDECAR_FILENAME + '.tmp-' + String(process.pid) + '-' + String(Date.now()));
    const payload = JSON.stringify(entries, null, 2) + '\n';
    try {
        writeFileSync(tmp, payload, 'utf8');
        renameSync(tmp, target);
    } catch (error) {
        try {
            unlinkSync(tmp);
        } catch  {}
        throw error;
    }
}
export function trustOf(m, docId) {
    const entry = m[docId];
    if (entry === undefined || entry === null) return inferTrust(docId);
    return entry.trust === 'untrusted' ? 'untrusted' : 'trusted';
}
