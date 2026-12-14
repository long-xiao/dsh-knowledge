import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ftsTokens } from './tokenizer.js';
import { INDEX_VERSION } from './constants.js';
import { isHeadingLine } from './heading.js';
const MAX_READ_LINES = 2000;
function packIndexWarning(packRoot) {
    try {
        const state = JSON.parse(readFileSync(join(packRoot, 'build_state.json'), 'utf8'));
        if (typeof state.index_version !== 'number' || state.index_version < INDEX_VERSION) {
            return 'pack was built with an older index layout: line numbers are not doc.md physical lines; run kb_build to rebuild';
        }
    } catch  {}
    return undefined;
}
export function resolveDocPath(packRoot, docId) {
    if (!docId || docId.includes('/') || docId.includes('\\') || docId.includes('..')) return null;
    const p = join(packRoot, 'references', docId, 'doc.md');
    try {
        const real = realpathSync(p);
        const refsRoot = realpathSync(join(packRoot, 'references'));
        if (relative(refsRoot, real).startsWith('..')) return null;
        return real;
    } catch  {
        return null;
    }
}
function sectionsFromTitleRows(rows, totalLines) {
    const titles = [];
    for (const r of rows){
        if (isHeadingLine(r.text)) titles.push({
            line: r.line_number,
            text: r.text.trim()
        });
    }
    const out = [];
    for(let i = 0; i < titles.length; i++){
        const t = titles[i];
        const endLine = i + 1 < titles.length ? titles[i + 1].line - 1 : totalLines;
        out.push({
            line: t.line,
            end_line: endLine,
            heading: t.text.slice(0, 120),
            line_count: endLine - t.line + 1
        });
    }
    return out;
}
function sectionsFromLines(lines) {
    const rows = [];
    for(let i = 0; i < lines.length; i++){
        if (isHeadingLine(lines[i] ?? '')) rows.push({
            line_number: i + 1,
            text: lines[i]
        });
    }
    return sectionsFromTitleRows(rows, lines.length);
}
function sectionContaining(sections, targetLine) {
    for (const s of sections){
        if (targetLine >= s.line && targetLine <= s.end_line) return s;
    }
    return null;
}
function markHits(linesData, tokens) {
    const tokenLowers = tokens.filter(Boolean).map((t)=>t.toLowerCase());
    if (tokenLowers.length === 0) return;
    for (const entry of linesData){
        const lineLower = (entry.text ?? '').toLowerCase();
        entry.hits = tokenLowers.reduce((acc, t)=>acc + (lineLower.includes(t) ? 1 : 0), 0);
    }
}
function readRange(lines, start, count) {
    const result = [];
    for(let i = Math.max(0, start - 1); i < Math.min(lines.length, start - 1 + count); i++){
        result.push({
            line: i + 1,
            text: (lines[i] ?? '').replace(/\s+$/, ''),
            hits: 0
        });
    }
    return result;
}
function openIndex(packRoot) {
    try {
        const conn = new DatabaseSync(join(packRoot, 'kb.sqlite'), {
            readOnly: true
        });
        conn.exec('PRAGMA cache_size = -65536');
        conn.exec('PRAGMA mmap_size = 268435456');
        conn.exec('PRAGMA temp_store = MEMORY');
        const hasLineText = conn.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'line_text'").get() !== undefined;
        if (!hasLineText) {
            conn.close();
            return null;
        }
        const maxLine = conn.prepare('SELECT MAX(line_number) AS m FROM line_text WHERE doc_id = ?');
        const titleStmt = conn.prepare('SELECT line_number, text FROM line_text WHERE doc_id = ? AND is_heading = 1 ORDER BY line_number');
        const rangeStmt = conn.prepare('SELECT line_number, text FROM line_text WHERE doc_id = ? AND line_number BETWEEN ? AND ? ORDER BY line_number');
        const cols = conn.prepare('PRAGMA table_info(line_text)').all();
        const hasLowerCol = cols.some((c)=>c.name === 'text_lower');
        let findRow;
        if (hasLowerCol) {
            const findStmt = conn.prepare(`SELECT line_number FROM line_text WHERE doc_id = ? AND line_number >= ? AND instr(COALESCE(text_lower, lower(text)), ?) > 0 ORDER BY line_number LIMIT 1`);
            findRow = (docId, afterLine, findLower)=>findStmt.get(docId, afterLine + 1, findLower) ?? null;
        } else {
            const scanStmt = conn.prepare('SELECT line_number, text FROM line_text WHERE doc_id = ? AND line_number >= ? ORDER BY line_number');
            findRow = (docId, afterLine, findLower)=>{
                for (const row of scanStmt.iterate(docId, afterLine + 1)){
                    if (row.text != null && row.text.toLowerCase().includes(findLower)) return {
                        line_number: row.line_number
                    };
                }
                return null;
            };
        }
        return {
            conn,
            totalLinesOf: (docId)=>maxLine.get(docId).m ?? 0,
            titleRows: (docId)=>titleStmt.all(docId),
            rangeRead: (docId, start, count)=>{
                if (count <= 0) return [];
                const rows = rangeStmt.all(docId, start, start + count - 1);
                return rows.map((r)=>({
                        line: r.line_number,
                        text: (r.text ?? '').replace(/\s+$/, '')
                    }));
            },
            findRow
        };
    } catch  {
        return null;
    }
}
export function runRead(packRoot, opts) {
    const docIds = (Array.isArray(opts.docId) ? opts.docId : [
        opts.docId
    ]).map((d)=>d.trim()).filter((d)=>d.length > 0);
    const tokens = opts.tokens ? ftsTokens(opts.tokens) : [];
    const idx = openIndex(packRoot);
    const warning = idx ? packIndexWarning(packRoot) : undefined;
    const result = {
        tool: 'kbtool',
        cmd: 'read',
        tokens: tokens.slice(0, 10),
        docs: [],
        ...warning ? {
            warning
        } : {}
    };
    const finalize = ()=>{
        if (idx) idx.conn.close();
        return result;
    };
    if (opts.sections) {
        for (const docId of docIds){
            if (idx) {
                const totalLines = idx.totalLinesOf(docId);
                if (totalLines === 0) {
                    result.docs.push({
                        doc_id: docId,
                        error: 'Document not found'
                    });
                    continue;
                }
                const sections = sectionsFromTitleRows(idx.titleRows(docId), totalLines);
                result.docs.push({
                    doc_id: docId,
                    mode: 'sections',
                    total_lines: totalLines,
                    section_count: sections.length,
                    sections: sections.slice(0, 200),
                    ...sections.length > 200 ? {
                        truncated: true
                    } : {}
                });
            } else {
                const docPath = resolveDocPath(packRoot, docId);
                if (!docPath) {
                    result.docs.push({
                        doc_id: docId,
                        error: 'Document not found'
                    });
                    continue;
                }
                const body = readFileSync(docPath, 'utf8');
                const sections = sectionsFromLines(body.split('\n'));
                result.docs.push({
                    doc_id: docId,
                    mode: 'sections',
                    total_lines: body.split('\n').length,
                    section_count: sections.length,
                    sections: sections.slice(0, 200),
                    ...sections.length > 200 ? {
                        truncated: true
                    } : {}
                });
            }
        }
        return finalize();
    }
    for (const docId of docIds){
        if (idx) {
            const totalLines = idx.totalLinesOf(docId);
            if (totalLines === 0) {
                result.docs.push({
                    doc_id: docId,
                    error: 'Document not found'
                });
                continue;
            }
            let readLines = [];
            let readMode = 'range';
            if (opts.around && opts.around > 0) {
                readMode = 'around';
                const targetLine = opts.around;
                if (targetLine > totalLines) {
                    result.docs.push({
                        doc_id: docId,
                        mode: 'around',
                        error: `line ${targetLine} out of range (total ${totalLines})`
                    });
                    continue;
                }
                const titles = idx.titleRows(docId);
                const sections = sectionsFromTitleRows(titles, totalLines);
                let secStart = 1;
                let secEnd = totalLines;
                if (sections.length > 0) {
                    const section = sectionContaining(sections, targetLine);
                    if (section) {
                        secStart = section.line;
                        secEnd = section.end_line;
                    } else {
                        secStart = 1;
                        secEnd = sections[0].line - 1;
                    }
                }
                const expand = Math.max(0, opts.expand ?? 0);
                if (expand > 0 && sections.length > 0) {
                    const secIdx = sections.findIndex((s)=>s.line === secStart && s.end_line === secEnd);
                    if (secIdx !== -1) {
                        const a = sections[Math.max(0, secIdx - expand)];
                        const b = sections[Math.min(sections.length - 1, secIdx + expand)];
                        if (a) secStart = a.line;
                        if (b) secEnd = b.end_line;
                    }
                }
                const secLen = secEnd - secStart + 1;
                if (secLen > MAX_READ_LINES) {
                    const half = Math.floor(MAX_READ_LINES / 2);
                    readLines = idx.rangeRead(docId, Math.max(1, targetLine - half), MAX_READ_LINES).map((l)=>({
                            ...l,
                            hits: 0
                        }));
                } else {
                    readLines = idx.rangeRead(docId, secStart, secLen).map((l)=>({
                            ...l,
                            hits: 0
                        }));
                }
            } else if (opts.find) {
                readMode = 'find';
                const findLower = opts.find.toLowerCase();
                const afterLine = Math.max(0, opts.after ?? 0);
                const hitLine = idx.findRow(docId, afterLine, findLower);
                if (hitLine === null) {
                    result.docs.push({
                        doc_id: docId,
                        mode: 'find',
                        find: opts.find,
                        after: afterLine,
                        found: false
                    });
                    continue;
                }
                const context = opts.expand ?? 10;
                const ctxStart = Math.max(1, hitLine.line_number - context);
                readLines = idx.rangeRead(docId, ctxStart, Math.min(context * 2 + 1, MAX_READ_LINES)).map((l)=>({
                        ...l,
                        hits: 0
                    }));
            } else if (opts.jump) {
                readMode = 'jump';
                let budget = MAX_READ_LINES;
                let invalid = [];
                for (const part of opts.jump.split(',')){
                    const p = part.trim();
                    if (!p) continue;
                    if (budget <= 0) break;
                    if (p.includes('-')) {
                        const [aRaw, bRaw] = p.split('-', 2);
                        const a = Number(aRaw);
                        const b = Number(bRaw);
                        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) {
                            invalid.push(p);
                            continue;
                        }
                        const n = Math.min(b - a + 1, budget);
                        readLines.push(...idx.rangeRead(docId, a, n).map((l)=>({
                                ...l,
                                hits: 0
                            })));
                        budget -= n;
                    } else {
                        const a = Number(p);
                        if (!Number.isInteger(a) || a < 1) {
                            invalid.push(p);
                            continue;
                        }
                        const n = Math.min(opts.count ?? 20, budget);
                        readLines.push(...idx.rangeRead(docId, a, n).map((l)=>({
                                ...l,
                                hits: 0
                            })));
                        budget -= n;
                    }
                }
                if (invalid.length > 0) {
                    result.docs.push({
                        doc_id: docId,
                        mode: 'jump',
                        error: `invalid ranges: ${invalid.join(', ')}`,
                        lines: readLines
                    });
                    continue;
                }
            } else {
                readMode = 'range';
                const start = Math.max(1, opts.start ?? 1);
                const count = Math.min(opts.count ?? 20, MAX_READ_LINES);
                if (start > totalLines) {
                    result.docs.push({
                        doc_id: docId,
                        mode: 'range',
                        error: `start ${start} out of range (total ${totalLines})`
                    });
                    continue;
                }
                readLines = idx.rangeRead(docId, start, count).map((l)=>({
                        ...l,
                        hits: 0
                    }));
            }
            markHits(readLines, tokens);
            const totalHits = readLines.reduce((acc, l)=>acc + l.hits, 0);
            const hitLines = readLines.filter((l)=>l.hits > 0).map((l)=>l.line);
            result.docs.push({
                doc_id: docId,
                mode: readMode,
                total_lines: totalLines,
                read_lines: readLines.length,
                total_token_hits: totalHits,
                hit_lines: hitLines.slice(0, 30),
                lines: readLines
            });
        } else {
            result.docs.push(readLegacyDoc(packRoot, docId, opts, tokens));
        }
    }
    return finalize();
}
function readLegacyDoc(packRoot, docId, opts, tokens) {
    const docPath = resolveDocPath(packRoot, docId);
    if (!docPath) return {
        doc_id: docId,
        error: 'Document not found'
    };
    const body = readFileSync(docPath, 'utf8');
    const lines = body.split('\n');
    const totalLines = lines.length;
    let readLines = [];
    let readMode = 'range';
    if (opts.around && opts.around > 0) {
        readMode = 'around';
        const targetLine = opts.around;
        if (targetLine > totalLines) {
            return {
                doc_id: docId,
                mode: 'around',
                error: `line ${targetLine} out of range (total ${totalLines})`
            };
        }
        const sections = sectionsFromLines(lines);
        let secStart = 1;
        let secEnd = totalLines;
        if (sections.length > 0) {
            const section = sectionContaining(sections, targetLine);
            if (section) {
                secStart = section.line;
                secEnd = section.end_line;
            } else {
                secStart = 1;
                secEnd = sections[0].line - 1;
            }
        }
        const expand = Math.max(0, opts.expand ?? 0);
        if (expand > 0 && sections.length > 0) {
            const secIdx = sections.findIndex((s)=>s.line === secStart && s.end_line === secEnd);
            if (secIdx !== -1) {
                const a = sections[Math.max(0, secIdx - expand)];
                const b = sections[Math.min(sections.length - 1, secIdx + expand)];
                if (a) secStart = a.line;
                if (b) secEnd = b.end_line;
            }
        }
        if (secEnd - secStart + 1 > MAX_READ_LINES) {
            const half = Math.floor(MAX_READ_LINES / 2);
            readLines = readRange(lines, Math.max(1, targetLine - half), MAX_READ_LINES);
        } else {
            readLines = readRange(lines, secStart, secEnd - secStart + 1);
        }
    } else if (opts.find) {
        readMode = 'find';
        const findLower = opts.find.toLowerCase();
        const afterLine = Math.max(0, opts.after ?? 0);
        const context = opts.expand ?? 10;
        let found = false;
        for(let i = afterLine; i < totalLines; i++){
            if ((lines[i] ?? '').toLowerCase().includes(findLower)) {
                const matchLine = i + 1;
                const ctxStart = Math.max(1, matchLine - context);
                readLines = readRange(lines, ctxStart, Math.min(context * 2 + 1, MAX_READ_LINES));
                found = true;
                break;
            }
        }
        if (!found) return {
            doc_id: docId,
            mode: 'find',
            find: opts.find,
            after: afterLine,
            found: false
        };
    } else if (opts.jump) {
        readMode = 'jump';
        let budget = MAX_READ_LINES;
        let invalid = [];
        for (const part of opts.jump.split(',')){
            const p = part.trim();
            if (!p || budget <= 0) continue;
            if (p.includes('-')) {
                const [aRaw, bRaw] = p.split('-', 2);
                const a = Number(aRaw);
                const b = Number(bRaw);
                if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a) {
                    invalid.push(p);
                    continue;
                }
                const n = Math.min(b - a + 1, budget);
                for (const ln of readRange(lines, a, n))readLines.push(ln);
                budget -= n;
            } else {
                const a = Number(p);
                if (!Number.isInteger(a) || a < 1) {
                    invalid.push(p);
                    continue;
                }
                const n = Math.min(opts.count ?? 20, budget);
                for (const ln of readRange(lines, a, n))readLines.push(ln);
                budget -= n;
            }
        }
        if (invalid.length > 0) {
            return {
                doc_id: docId,
                mode: 'jump',
                error: `invalid ranges: ${invalid.join(', ')}`,
                lines: readLines
            };
        }
        readLines = readLines.slice(0, MAX_READ_LINES);
    } else {
        readMode = 'range';
        const start = Math.max(1, opts.start ?? 1);
        const count = Math.min(opts.count ?? 20, MAX_READ_LINES);
        if (start > totalLines) {
            return {
                doc_id: docId,
                mode: 'range',
                error: `start ${start} out of range (total ${totalLines})`
            };
        }
        readLines = readRange(lines, start, count);
    }
    markHits(readLines, tokens);
    const totalHits = readLines.reduce((acc, l)=>acc + l.hits, 0);
    const hitLines = readLines.filter((l)=>l.hits > 0).map((l)=>l.line);
    return {
        doc_id: docId,
        mode: readMode,
        total_lines: totalLines,
        read_lines: readLines.length,
        total_token_hits: totalHits,
        hit_lines: hitLines.slice(0, 30),
        lines: readLines
    };
}
