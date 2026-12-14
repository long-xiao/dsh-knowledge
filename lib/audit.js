import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
const AUDIT_FILE = '.audit.jsonl';
export function auditPath(root) {
    return join(root, AUDIT_FILE);
}
export async function appendAudit(root, e) {
    await mkdir(root, {
        recursive: true
    });
    await appendFile(auditPath(root), JSON.stringify(e) + '\n', 'utf8');
}
export async function readAudit(root, limit) {
    let raw;
    try {
        raw = await readFile(auditPath(root), 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
    const entries = [];
    for (const line of raw.split('\n')){
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        try {
            entries.push(JSON.parse(trimmed));
        } catch  {}
    }
    if (limit !== undefined && Number.isFinite(limit) && limit > 0 && entries.length > limit) {
        return entries.slice(entries.length - limit);
    }
    return entries;
}
