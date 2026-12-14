import { readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ftsTokens, normalizeAliasText } from './tokenizer.js';
import { hasLineIndex } from './db.js';
import { INDEX_VERSION } from './constants.js';
const WINDOW_SIZE_DEFAULT = 20;
const WINDOW_SCAN_STEP = 5;
const MIN_ASCII_TOKENS_FOR_WINDOW = 4;
const MIN_IDENTIFIER_LEN = 4;
const EXACT_MATCH_BOOST = -1.0;
const MAX_MATCH_LINES = 10;
const MIN_CONFIDENCE_HIGH = 0.62;
const OOS_OOV_RATIO = 0.85;
const CATEGORY_BOOST = {
    standard: 1.5,
    method: 1.3,
    regulation: 0.85,
    notice: 0.7,
    other: 1.0
};
export function docCategory(sourceFile, docId) {
    const lower = `${sourceFile ?? ''} ${docId ?? ''}`.toLowerCase();
    if ([
        'gb ',
        'gb/t ',
        'jtg ',
        'jtg/t ',
        'jgj ',
        'jgj/t ',
        'cjj ',
        'cjj/t ',
        'jt/t ',
        'jtt ',
        'qb_',
        'qb ',
        '规范',
        '规程',
        '标准',
        '工法'
    ].some((p)=>lower.includes(p))) return 'standard';
    if ([
        '通知',
        '号文',
        '明白卡',
        '规定有关问题'
    ].some((p)=>lower.includes(p))) return 'notice';
    if ([
        '令第',
        '管理条例',
        '管理办法',
        '监督办法',
        '安全生产法'
    ].some((p)=>lower.includes(p))) return 'regulation';
    return 'other';
}
function rewriteStdNumbers(rawQuery) {
    const fixes = [
        [
            /\bJT\s*\/\s*T\b/gi,
            'JTT'
        ],
        [
            /\bGB\s*\/\s*T\b/gi,
            'GB_T'
        ],
        [
            /\bJTG\s*\/\s*T\b/gi,
            'JTG_T'
        ],
        [
            /\bJGJ\s*\/\s*T\b/gi,
            'JGJ_T'
        ],
        [
            /\bCJJ\s*\/\s*T\b/gi,
            'CJJ_T'
        ],
        [
            /\bJTG\b(?![\s_/]*T)/gi,
            'JTG '
        ],
        [
            /\bAQ\s*\/\s*T\b/gi,
            'AQ_T'
        ],
        [
            /\bGA\s*\/\s*T\b/gi,
            'GA_T'
        ]
    ];
    let out = rawQuery;
    for (const [pattern, replacement] of fixes){
        out = out.replace(pattern, replacement);
    }
    return out;
}
const EXACT_IDENTIFIER_PATTERNS = [
    /\b(?:BS\s*\/?\s*EN|EN|ISO|ASTM|DIN|JIS)\s+[A-Z]{0,2}\d{1,4}(?:\s*[-—–]\s*\d{1,4}){0,2}(?:\s*:\s*\d{4})?/gi,
    /\b(?:JT\s*\/\s*T|GB\s*\/\s*T|JTG\s*\/\s*T|JGJ\s*\/\s*T|CJJ\s*\/\s*T|JTG|GB|JGJ|CJJ|JT|AQ|GA)\s+[A-Z]?\d{1,4}(?:\s*[-—–]\s*\d{1,4}){0,2}/gi,
    /第[一二三四五六七八九十百千\d]+[章节回]/g,
    /(?:^|[\s(])((?:[A-Z]{2,}\s*)?\d+(?:[.-]\d+)+)(?:[\s)]|$)/gi
];
function extractIdentifierCandidates(rawQuery) {
    const candidates = new Set();
    const qNorm = normalizeAliasText(rawQuery);
    if (qNorm.length >= MIN_IDENTIFIER_LEN) candidates.add(rawQuery);
    for (const pat of EXACT_IDENTIFIER_PATTERNS){
        for (const m of rawQuery.matchAll(pat)){
            const unit = m[0].trim();
            const unitNorm = normalizeAliasText(unit);
            if (unit && unitNorm.length >= MIN_IDENTIFIER_LEN) candidates.add(unit);
        }
    }
    return [
        ...candidates
    ].sort((a, b)=>{
        const diff = normalizeAliasText(b).length - normalizeAliasText(a).length;
        return diff !== 0 ? diff : a < b ? -1 : 1;
    });
}
function exactIdentifierMatch(conn, rawQuery, topK, docIds) {
    const candidates = extractIdentifierCandidates(rawQuery);
    if (candidates.length === 0) return [];
    const filter = docIds && docIds.length > 0 ? ` AND doc_id IN (${docIds.map(()=>'?').join(',')})` : '';
    const params = docIds && docIds.length > 0 ? docIds : [];
    const rows = conn.prepare(`SELECT doc_id, doc_title, source_file FROM docs WHERE is_active = 1${filter}`).all(...params);
    const seenDocIds = new Set();
    const matches = [];
    for (const candidate of candidates){
        const qNorm = normalizeAliasText(candidate);
        if (qNorm.length < MIN_IDENTIFIER_LEN) continue;
        for (const r of rows){
            const docId = r.doc_id;
            if (seenDocIds.has(docId)) continue;
            if (!safeDocId(docId)) continue;
            const docIdNorm = normalizeAliasText(docId);
            const titleNorm = normalizeAliasText(r.doc_title);
            const idMatch = docIdNorm.length > 0 && (docIdNorm.includes(qNorm) || qNorm.includes(docIdNorm));
            const titleMatch = titleNorm.length > 0 && (titleNorm.includes(qNorm) || qNorm.includes(titleNorm));
            if (!idMatch && !titleMatch) continue;
            if (idMatch && /^\d+$/.test(docIdNorm) && /[a-z]/.test(qNorm) && docIdNorm.length < qNorm.length) continue;
            seenDocIds.add(docId);
            const lenDiff = idMatch ? Math.abs(docIdNorm.length - qNorm.length) : Math.abs(titleNorm.length - qNorm.length);
            const rank = [
                idMatch ? 0 : 1,
                -qNorm.length,
                lenDiff,
                -Math.max(docIdNorm.length, titleNorm.length)
            ];
            matches.push({
                docId,
                title: r.doc_title,
                file: r.source_file,
                rank
            });
        }
    }
    matches.sort((a, b)=>{
        const ar = a.rank;
        const br = b.rank;
        for(let i = 0; i < 4; i++){
            const av = ar[i] ?? 0;
            const bv = br[i] ?? 0;
            if (av !== bv) return av - bv;
        }
        return 0;
    });
    return matches.slice(0, topK).map((m)=>[
            m.docId,
            m.title,
            m.file,
            EXACT_MATCH_BOOST
        ]);
}
export function windowDensityScore(text, queryTokens, windowSize, scanStep) {
    if (!text) return 0;
    return windowDensityScoreLines(text.split('\n').map((l)=>l.toLowerCase()), queryTokens, windowSize, scanStep);
}
function wholeTextDensity(lowerLines, queryTokens) {
    const window = lowerLines.join('\n');
    const windowTokens = new Set();
    for (const m of window.matchAll(/[a-z]+/g))windowTokens.add(m[0]);
    const cjkMatched = [
        ...queryTokens
    ].filter((t)=>window.includes(t)).length;
    const asciiMatched = [
        ...queryTokens
    ].filter((t)=>windowTokens.has(t)).length;
    return Math.max(cjkMatched, asciiMatched);
}
function windowDensityScoreLines(lowerLines, queryTokens, windowSize, scanStep) {
    if (queryTokens.size === 0 || lowerLines.length === 0) return 0;
    const asciiRe = /[a-z]+/g;
    const cjkQuery = [
        ...queryTokens
    ].filter((t)=>t.length >= 2 && !/^[\x00-\x7F]*$/.test(t));
    const scoreWindow = (start, end)=>{
        const asciiInWindow = new Set();
        for(let i = start; i < end; i++){
            for (const m of (lowerLines[i] ?? '').matchAll(asciiRe))asciiInWindow.add(m[0]);
        }
        let asciiMatched = 0;
        for (const t of queryTokens){
            if (asciiInWindow.has(t)) asciiMatched++;
        }
        let cjkMatched = 0;
        for (const t of cjkQuery){
            for(let i = start; i < end; i++){
                if ((lowerLines[i] ?? '').includes(t)) {
                    cjkMatched++;
                    break;
                }
            }
        }
        return asciiMatched + cjkMatched;
    };
    if (lowerLines.length <= windowSize) {
        const window = lowerLines.join('\n');
        const windowTokens = new Set();
        for (const m of window.matchAll(asciiRe))windowTokens.add(m[0]);
        let cjkMatched = 0;
        for (const t of queryTokens){
            if (window.includes(t)) cjkMatched++;
        }
        let asciiMatched = 0;
        for (const t of queryTokens){
            if (windowTokens.has(t)) asciiMatched++;
        }
        return Math.max(cjkMatched, asciiMatched);
    }
    let best = 0;
    for(let start = 0; start <= lowerLines.length - windowSize; start += scanStep){
        const matched = scoreWindow(start, start + windowSize);
        if (matched > best) best = matched;
    }
    return best;
}
export function densityFromLineIndexStreaming(conn, docId, queryTokens, windowSize, scanStep) {
    try {
        const cursor = conn.prepare('SELECT line_number, text FROM line_text WHERE doc_id = ? ORDER BY line_number').iterate(docId);
        const lines = [];
        for (const row of cursor)lines.push((row.text ?? "").toLowerCase());
        const lc = conn.prepare('SELECT line_count FROM docs WHERE doc_id = ?').get(docId);
        if (lc && lc.line_count > 0 && lc.line_count <= windowSize) {
            return wholeTextDensity(lines, queryTokens);
        }
        return windowDensityScoreLines(lines, queryTokens, windowSize, scanStep);
    } catch  {
        return 0;
    }
}
export function densityScoresByIndex(conn, docIds, queryTokens, windowSize, scanStep) {
    const out = new Map(docIds.map((d)=>[
            d,
            0
        ]));
    const tokens = [
        ...queryTokens
    ].filter((t)=>/^[a-z]+$/.test(t));
    if (tokens.length === 0 || docIds.length === 0) return out;
    let lineCounts;
    try {
        const ph = docIds.map(()=>'?').join(',');
        lineCounts = conn.prepare(`SELECT doc_id, line_count FROM docs WHERE doc_id IN (${ph})`).all(...docIds);
    } catch  {
        return out;
    }
    const lineCountByDoc = new Map(lineCounts.map((r)=>[
            r.doc_id,
            r.line_count
        ]));
    const maxLineStmt = conn.prepare('SELECT MAX(line_number) AS m FROM line_text WHERE doc_id = ?');
    const maxLine = maxLineStmt.get.bind(maxLineStmt);
    const hitByDoc = new Map();
    try {
        const ph = docIds.map(()=>'?').join(',');
        const stmt = conn.prepare(`
      SELECT r.doc_id, r.line_number
      FROM line_fts JOIN line_rowmap r ON r.rowid = line_fts.rowid
      WHERE line_fts MATCH ? AND r.doc_id IN (${ph})
    `);
        const rowsFor = stmt.all.bind(stmt);
        for (const t of tokens){
            const rows = rowsFor(`"${t.replaceAll('"', '""')}"`, ...docIds);
            for (const r of rows){
                let byToken = hitByDoc.get(r.doc_id);
                if (!byToken) {
                    byToken = new Map();
                    hitByDoc.set(r.doc_id, byToken);
                }
                let lines = byToken.get(t);
                if (!lines) {
                    lines = [];
                    byToken.set(t, lines);
                }
                lines.push(r.line_number);
            }
        }
    } catch  {
        for (const docId of docIds){
            out.set(docId, densityFromLineIndexStreaming(conn, docId, queryTokens, windowSize, scanStep));
        }
        return out;
    }
    for (const docId of docIds){
        const totalLines = lineCountByDoc.get(docId) ?? 0;
        if (totalLines > 0 && totalLines <= windowSize) {
            const lines = [];
            try {
                const cursor = conn.prepare('SELECT line_number, text FROM line_text WHERE doc_id = ? ORDER BY line_number').iterate(docId);
                for (const row of cursor)lines.push((row.text ?? "").toLowerCase());
            } catch  {
                continue;
            }
            out.set(docId, wholeTextDensity(lines, queryTokens));
            continue;
        }
        const byToken = hitByDoc.get(docId);
        if (!byToken) {
            out.set(docId, densityFromLineIndexStreaming(conn, docId, queryTokens, windowSize, scanStep));
            continue;
        }
        let maxSlot = totalLines - windowSize;
        try {
            const m = maxLine(docId)?.m;
            if (typeof m === 'number' && m > 0) maxSlot = m - windowSize;
        } catch  {}
        const coverage = new Map();
        for (const [, lines] of byToken){
            lines.sort((a, b)=>a - b);
            const slots = new Set();
            for (const l of lines){
                const lo = Math.max(0, l - windowSize);
                const hi = Math.min(l - 1, maxSlot);
                if (lo > hi) continue;
                for(let slot = Math.ceil(lo / scanStep) * scanStep; slot <= hi; slot += scanStep){
                    slots.add(slot);
                }
            }
            for (const slot of slots){
                coverage.set(slot, (coverage.get(slot) ?? 0) + 1);
            }
        }
        let best = 0;
        for (const v of coverage.values()){
            if (v > best) best = v;
        }
        out.set(docId, best);
    }
    return out;
}
function searchDocs(conn, rawQuery, opts) {
    const exact = exactIdentifierMatch(conn, rawQuery, opts.topK, opts.docIds);
    const tokens = ftsTokens(rawQuery);
    const searchTokens = opts.matchTokens && opts.matchTokens.length > 0 ? opts.matchTokens : tokens;
    if (searchTokens.length === 0) return exact.map(([docId, title, file, score])=>({
            docId,
            title,
            file,
            score
        }));
    const matchExpr = searchTokens.slice(0, 64).map((t)=>`"${t.replaceAll('"', '""')}"`).join(' OR ');
    const candidateK = opts.windowDensity === false ? opts.topK : opts.topK * 3;
    const ftsLimit = Math.max(1, candidateK - exact.length);
    const filter = opts.docIds && opts.docIds.length > 0 ? ` AND d.doc_id IN (${opts.docIds.map(()=>'?').join(',')})` : '';
    const params = opts.docIds && opts.docIds.length > 0 ? [
        ...opts.docIds
    ] : [];
    const exactIds = new Set(exact.map((e)=>e[0]));
    const excluded = exactIds.size > 0 ? ' AND d.doc_id NOT IN (' + [
        ...exactIds
    ].map(()=>'?').join(',') + ')' : '';
    const exParams = exactIds.size > 0 ? [
        ...exactIds
    ] : [];
    const rows = conn.prepare(`
    SELECT d.doc_id, d.doc_title, d.source_file, bm25(doc_fts, 10.0, 1.0) AS rank
    FROM doc_fts JOIN docs d ON d.doc_row_id = doc_fts.rowid
    WHERE doc_fts MATCH ? AND d.is_active = 1${filter}${excluded}
    ORDER BY rank LIMIT ?
  `).all(matchExpr, ...params, ...exParams, ftsLimit);
    let merged = rows.map((r)=>[
            r.doc_id,
            r.doc_title,
            r.source_file,
            r.rank
        ]);
    if (merged.length > 0) {
        const top1Abs = Math.abs(merged[0]?.[3] ?? 1) || 1;
        merged = merged.map(([docId, title, file, score])=>[
                docId,
                title,
                file,
                score / top1Abs
            ]);
        merged = merged.map(([docId, title, file, score])=>[
                docId,
                title,
                file,
                score * (CATEGORY_BOOST[docCategory(file, docId)] ?? 1.0)
            ]);
        merged.sort((a, b)=>(a[3] ?? 0) - (b[3] ?? 0));
    }
    const asciiTokens = tokens.filter((t)=>/^[\x00-\x7F]*$/.test(t));
    const asciiTokenCount = new Set(asciiTokens).size;
    const useDensity = opts.windowDensity !== false && merged.length > 1 && asciiTokenCount >= MIN_ASCII_TOKENS_FOR_WINDOW;
    if (useDensity) {
        const queryTokens = new Set(tokens.filter((t)=>/^[\x00-\x7F]*$/.test(t)));
        const scored = [];
        const hasIndex = hasLineIndex(conn);
        let densities;
        if (hasIndex) {
            densities = densityScoresByIndex(conn, merged.map((m)=>m[0]), queryTokens, WINDOW_SIZE_DEFAULT, WINDOW_SCAN_STEP);
        } else {
            densities = new Map();
        }
        merged.forEach((item, bm25Rank)=>{
            let density = 0;
            if (hasIndex) {
                density = densities.get(item[0]) ?? 0;
            } else {
                const body = getDocBody(item[0], opts.packRoot);
                if (body) {
                    density = windowDensityScore(body, queryTokens, WINDOW_SIZE_DEFAULT, WINDOW_SCAN_STEP);
                }
            }
            scored.push([
                density,
                bm25Rank,
                item
            ]);
        });
        scored.sort((a, b)=>b[0] - a[0] || a[1] - b[1]);
        merged = scored.map(([, , item])=>item);
    }
    const seen = new Set();
    const out = [];
    for (const item of [
        ...exact,
        ...merged
    ]){
        if (seen.has(item[0])) continue;
        seen.add(item[0]);
        out.push({
            docId: item[0],
            title: item[1],
            file: item[2],
            score: item[3]
        });
        if (out.length >= opts.topK) break;
    }
    return out;
}
function safeDocId(docId) {
    if (!docId || docId.includes('/') || docId.includes('\\') || docId.includes('..')) return false;
    return true;
}
export function getDocBody(docId, packRoot) {
    if (!safeDocId(docId)) return '';
    const refPath = join(packRoot, 'references', docId, 'doc.md');
    try {
        const real = realpathSync(refPath);
        const refsRoot = realpathSync(join(packRoot, 'references'));
        if (relative(refsRoot, real).startsWith('..')) return '';
        return readFileSync(real, 'utf8');
    } catch  {
        return '';
    }
}
export function findMatchingLines(bodyText, tokens, maxMatches = MAX_MATCH_LINES) {
    if (!bodyText || tokens.length === 0) return [];
    const tokenLowers = tokens.filter(Boolean).map((t)=>t.toLowerCase());
    const raw = [];
    bodyText.split('\n').forEach((line, idx)=>{
        const lineLower = line.toLowerCase();
        const hitCount = tokenLowers.reduce((acc, t)=>acc + (lineLower.includes(t) ? 1 : 0), 0);
        if (hitCount > 0) raw.push([
            hitCount,
            idx + 1,
            line.replace(/\s+$/, '')
        ]);
    });
    raw.sort((a, b)=>b[0] - a[0] || a[1] - b[1]);
    return raw.slice(0, maxMatches).map(([, line, text])=>({
            line,
            text
        }));
}
export function findMatchingLinesStream(conn, docId, tokens, opts = {}) {
    const active = tokens.filter(Boolean).map((t)=>t.toLowerCase());
    const maxMatches = Math.max(1, opts.maxMatches ?? MAX_MATCH_LINES);
    const result = {
        matches: [],
        covered: new Set(),
        phraseHit: false
    };
    if (active.length === 0) return result;
    let hasLowerCol = false;
    try {
        const cols = conn.prepare('PRAGMA table_info(line_text)').all();
        hasLowerCol = cols.some((c)=>c.name === 'text_lower');
    } catch  {
        return result;
    }
    const where = hasLowerCol ? active.map(()=>'instr(COALESCE(text_lower, lower(text)), ?) > 0').join(' OR ') : active.map(()=>'instr(lower(text), ?) > 0').join(' OR ');
    const projection = hasLowerCol ? 'line_number, text, text_lower' : 'line_number, text';
    let rows;
    try {
        rows = conn.prepare(`SELECT ${projection} FROM line_text WHERE doc_id = ? AND (${where}) ORDER BY line_number`).iterate(docId, ...active);
    } catch  {
        return result;
    }
    const buckets = new Map();
    const queryLower = opts.queryLower ? opts.queryLower.toLowerCase() : '';
    for (const row of rows){
        const lineLower = hasLowerCol && row.text_lower != null ? row.text_lower : (row.text ?? '').toLowerCase();
        let hitCount = 0;
        for (const t of active){
            if (lineLower.includes(t)) {
                hitCount += 1;
                result.covered.add(t);
            }
        }
        if (hitCount === 0) continue;
        if (queryLower && lineLower.includes(queryLower)) result.phraseHit = true;
        let bucket = buckets.get(hitCount);
        if (!bucket) {
            bucket = [];
            buckets.set(hitCount, bucket);
        }
        if (bucket.length < maxMatches) bucket.push({
            line: row.line_number,
            text: (row.text ?? '').replace(/\s+$/, '')
        });
    }
    const sorted = [
        ...buckets.entries()
    ].sort((a, b)=>b[0] - a[0]);
    result.matches = sorted.flatMap(([, bucket])=>bucket).slice(0, maxMatches);
    return result;
}
export function findMatchingLinesByText(conn, docId, tokens, maxMatches = MAX_MATCH_LINES) {
    return findMatchingLinesStream(conn, docId, tokens, {
        maxMatches
    }).matches;
}
function extractQueryUnits(rawQuery) {
    let text = rawQuery;
    const identifierUnits = [];
    for (const pat of EXACT_IDENTIFIER_PATTERNS){
        for (const m of text.matchAll(pat)){
            const unit = m[0].trim();
            if (unit && unit.length >= 2) identifierUnits.push(unit);
        }
        text = text.replace(pat, ' ');
    }
    const contentUnits = [];
    for (const m of text.matchAll(/[\u4e00-\u9fff]+/g)){
        if (m[0].length >= 2) contentUnits.push(m[0]);
    }
    for (const m of text.matchAll(/[a-zA-Z0-9_]{2,}/g)){
        contentUnits.push(m[0]);
    }
    return {
        identifierUnits,
        contentUnits
    };
}
function checkIdentifierHits(identifierUnits, results) {
    if (identifierUnits.length === 0 || results.length === 0) return false;
    const normalizedUnits = identifierUnits.map(normalizeAliasText);
    for (const r of results){
        const docIdNorm = normalizeAliasText(r.docId);
        const titleNorm = normalizeAliasText(r.title);
        for (const uNorm of normalizedUnits){
            if (!uNorm) continue;
            if (docIdNorm.includes(uNorm) || uNorm.includes(docIdNorm)) return true;
            if (titleNorm.includes(uNorm) || uNorm.includes(titleNorm)) return true;
        }
    }
    return false;
}
function queryOovRatio(conn, tokens) {
    const uniq = new Set(tokens.filter(Boolean).slice(0, 64));
    if (uniq.size === 0) return 0;
    let present = 0;
    for (const t of uniq){
        try {
            const r = conn.prepare('SELECT 1 FROM doc_fts WHERE doc_fts MATCH ? LIMIT 1').get(`"${t.replaceAll('"', '""')}"`);
            if (r) present += 1;
        } catch  {}
    }
    return 1 - present / uniq.size;
}
function confidenceFromBody(bm25Score, category, rawQuery, bodyText, rawTokens, topMatches) {
    const bm25Component = Math.min(Math.abs(bm25Score), 1.0);
    const maxBoost = Math.max(...Object.values(CATEGORY_BOOST));
    const catComponent = (CATEGORY_BOOST[category] ?? 1.0) / maxBoost;
    const bodyLower = (bodyText ?? '').toLowerCase();
    let tokenCoverage = 0;
    if (rawTokens.length > 0 && bodyText) {
        const covered = rawTokens.reduce((acc, t)=>acc + (bodyLower.includes(t.toLowerCase()) ? 1 : 0), 0);
        tokenCoverage = covered / rawTokens.length;
    }
    const phraseBonus = bodyLower.includes(rawQuery.toLowerCase()) ? 1 : 0;
    const longTokens = rawTokens.filter((t)=>t.length >= 3).map((t)=>t.toLowerCase());
    let longCoverage = 1;
    if (longTokens.length > 0 && topMatches.length > 0) {
        const topText = topMatches.map((m)=>(m.text ?? '').toLowerCase()).join('\n');
        const coveredLong = longTokens.reduce((acc, t)=>acc + (topText.includes(t) ? 1 : 0), 0);
        longCoverage = coveredLong / longTokens.length;
    }
    return 0.3 * bm25Component + 0.2 * catComponent + 0.1 * tokenCoverage + 0.1 * phraseBonus + 0.3 * longCoverage;
}
function confidenceFromLines(bm25Score, category, rawTokens, covered, phraseHit, topMatches) {
    const bm25Component = Math.min(Math.abs(bm25Score), 1.0);
    const maxBoost = Math.max(...Object.values(CATEGORY_BOOST));
    const catComponent = (CATEGORY_BOOST[category] ?? 1.0) / maxBoost;
    let tokenCoverage = 0;
    if (rawTokens.length > 0) {
        const coveredCount = rawTokens.reduce((acc, t)=>acc + (covered.has(t.toLowerCase()) ? 1 : 0), 0);
        tokenCoverage = coveredCount / rawTokens.length;
    }
    const phraseBonus = phraseHit ? 1 : 0;
    const longTokens = rawTokens.filter((t)=>t.length >= 3).map((t)=>t.toLowerCase());
    let longCoverage = 1;
    if (longTokens.length > 0 && topMatches.length > 0) {
        const topText = topMatches.map((m)=>(m.text ?? '').toLowerCase()).join('\n');
        const coveredLong = longTokens.reduce((acc, t)=>acc + (topText.includes(t) ? 1 : 0), 0);
        longCoverage = coveredLong / longTokens.length;
    }
    return 0.3 * bm25Component + 0.2 * catComponent + 0.1 * tokenCoverage + 0.1 * phraseBonus + 0.3 * longCoverage;
}
function loadSynonyms(packRoot) {
    try {
        const data = JSON.parse(readFileSync(join(packRoot, 'synonyms.json'), 'utf8'));
        if (typeof data !== 'object' || data === null || Array.isArray(data)) return {};
        const out = {};
        for (const [key, vals] of Object.entries(data)){
            const list = Array.isArray(vals) ? vals : [
                vals
            ];
            out[String(key).toLowerCase()] = list.map((v)=>String(v).toLowerCase());
        }
        return out;
    } catch  {
        return {};
    }
}
function expandTokens(tokens, synonyms) {
    const expanded = [
        ...tokens
    ];
    const seen = new Set(tokens);
    for (const t of tokens){
        for (const syn of synonyms[t] ?? []){
            if (syn && !seen.has(syn)) {
                seen.add(syn);
                expanded.push(syn);
            }
        }
    }
    return expanded;
}
function packIndexWarning(packRoot) {
    try {
        const state = JSON.parse(readFileSync(join(packRoot, 'build_state.json'), 'utf8'));
        if (typeof state.index_version !== 'number' || state.index_version < INDEX_VERSION) {
            return 'pack was built with an older index layout: line numbers are not doc.md physical lines; run kb_build to rebuild';
        }
    } catch  {}
    return undefined;
}
export function runQuery(packRoot, rawQuery, opts = {}) {
    const indexWarning = packIndexWarning(packRoot);
    const run = ()=>{
        const topK = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 10)));
        const docIds = opts.docIds && opts.docIds.length > 0 ? opts.docIds.slice(0, 200) : undefined;
        const query = rawQuery.trim();
        const empty = (status, nextAction, oosReason)=>({
                tool: 'kbtool',
                cmd: 'query',
                query,
                status,
                fts_match: '',
                results: [],
                next_action: nextAction,
                ...oosReason ? {
                    oos_reason: oosReason
                } : {}
            });
        if (!query) return empty('no_hits', 'retry_broader_or_stop');
        let conn = null;
        try {
            conn = new DatabaseSync(join(packRoot, 'kb.sqlite'), {
                readOnly: true
            });
            conn.exec('PRAGMA cache_size = -65536');
            conn.exec('PRAGMA mmap_size = 268435456');
            conn.exec('PRAGMA temp_store = MEMORY');
        } catch (error) {
            try {
                conn?.close();
            } catch  {}
            return {
                tool: 'kbtool',
                cmd: 'query',
                query,
                status: 'no_hits',
                fts_match: '',
                results: [],
                next_action: 'verify_pack_integrity_or_rebuild',
                error: `kb.sqlite unreadable: ${error.message}`
            };
        }
        try {
            const normalizedQuery = rewriteStdNumbers(query);
            let tokens;
            let expandedTokens;
            let searchResults;
            try {
                tokens = ftsTokens(normalizedQuery);
                expandedTokens = expandTokens(tokens, loadSynonyms(packRoot));
                searchResults = searchDocs(conn, query, {
                    topK,
                    packRoot,
                    matchTokens: expandedTokens,
                    ...docIds ? {
                        docIds
                    } : {}
                });
            } catch (error) {
                return {
                    tool: 'kbtool',
                    cmd: 'query',
                    query,
                    status: 'no_hits',
                    fts_match: '',
                    results: [],
                    next_action: 'verify_pack_integrity_or_rebuild',
                    error: `kb.sqlite unusable: ${error.message}`
                };
            }
            if (searchResults.length === 0) return empty('no_hits', 'retry_broader_or_stop');
            const matchExpr = tokens.slice(0, 64).map((t)=>`"${t.replaceAll('"', '""')}"`).join(' OR ');
            const rawTokens = ftsTokens(query);
            const allLineTokens = [
                ...new Set([
                    ...tokens,
                    ...rawTokens
                ])
            ];
            const { identifierUnits } = extractQueryUnits(query);
            const idHits = identifierUnits.length > 0 ? checkIdentifierHits(identifierUnits, searchResults) : false;
            let isOutOfScope = false;
            let oosReason = '';
            if (identifierUnits.length > 0 && !idHits) {
                isOutOfScope = true;
                oosReason = 'identifier_missed';
            } else if (idHits) {
                isOutOfScope = false;
            } else {
                const oov = queryOovRatio(conn, rawTokens);
                if (oov >= OOS_OOV_RATIO) {
                    isOutOfScope = true;
                    oosReason = `high_oov_${oov.toFixed(2)}`;
                }
            }
            if (isOutOfScope) return empty('no_hits', 'out_of_scope', oosReason);
            const LINE_SCAN_DOC_LIMIT = 5;
            const useIndex = hasLineIndex(conn);
            const queryLower = query.toLowerCase();
            let results = [];
            let topScan = null;
            for(let i = 0; i < searchResults.length; i++){
                const r = searchResults[i];
                let matches = [];
                if (i < LINE_SCAN_DOC_LIMIT) {
                    if (useIndex) {
                        const scan = findMatchingLinesStream(conn, r.docId, allLineTokens, {
                            queryLower
                        });
                        matches = scan.matches;
                        if (i === 0) topScan = scan;
                    } else {
                        matches = findMatchingLines(getDocBody(r.docId, packRoot), allLineTokens);
                    }
                }
                results.push({
                    file: r.file,
                    doc_id: r.docId,
                    title: r.title,
                    score: r.score,
                    matches
                });
            }
            const top = results[0];
            if (!top) return empty('no_hits', 'retry_broader_or_stop');
            const topCat = docCategory(top.file, top.doc_id);
            const confidence = useIndex && topScan ? confidenceFromLines(top.score, topCat, tokens, topScan.covered, topScan.phraseHit, top.matches) : confidenceFromBody(top.score, topCat, query, getDocBody(top.doc_id, packRoot), tokens, top.matches);
            const status = confidence >= MIN_CONFIDENCE_HIGH && (topCat === 'standard' || topCat === 'method') ? 'high_confidence' : 'needs_verification';
            return {
                tool: 'kbtool',
                cmd: 'query',
                query,
                status,
                fts_match: matchExpr,
                results: results.slice(0, 5),
                next_action: 'read_file_at_lines',
                ...indexWarning && useIndex ? {
                    warning: indexWarning
                } : {}
            };
        } finally{
            conn.close();
        }
    };
    return run();
}
