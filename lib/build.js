import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { extractToMarkdown, BuildError } from './extract.js';
import { openKbForWrite, writeDoc, deleteDoc, finalizeKb } from './db.js';
import { ftsTokens, deriveSourceVersion } from './tokenizer.js';
import { renderGeneratedSkillMd } from './skill-md.js';
import { INDEX_VERSION } from './constants.js';
function slugifyAscii(stem) {
    let s = stem.normalize('NFKC').toLowerCase();
    s = s.replace(/(?<![a-z0-9\u4e00-\u9fff])v(?=\d+\b)/g, 'versionkeep_');
    s = s.replace(/([a-z])(\d)/g, '$1-$2');
    s = s.replace(/(\d)([a-z])/g, '$1-$2');
    s = s.replace('versionkeep_', 'v');
    const bracketMap = [
        [
            '〔',
            '['
        ],
        [
            '〕',
            ']'
        ],
        [
            '（',
            '('
        ],
        [
            '）',
            ')'
        ],
        [
            '《',
            ''
        ],
        [
            '》',
            ''
        ],
        [
            '　',
            '-'
        ]
    ];
    for (const [old, replacement] of bracketMap){
        s = s.replaceAll(old, replacement);
    }
    s = s.replace(/[^a-z0-9\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/g, '-');
    s = s.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
    return s || 'doc';
}
function commonPrefix(paths) {
    if (paths.length === 0) return '';
    let prefix = dirname(paths[0]);
    for (const p of paths.slice(1)){
        while(!p.startsWith(prefix)){
            const parent = dirname(prefix);
            if (parent === prefix) return prefix;
            prefix = parent;
        }
    }
    return prefix;
}
function assignDocIds(inputs) {
    const baseOf = new Map();
    for (const abs of inputs){
        const stem = basename(abs, extname(abs));
        let base = slugifyAscii(stem);
        if (base.length > 48) base = base.slice(0, 48).replace(/-+$/, '') || 'doc';
        baseOf.set(abs, base);
    }
    const counts = new Map();
    for (const base of baseOf.values())counts.set(base, (counts.get(base) ?? 0) + 1);
    const root = commonPrefix(inputs);
    const out = new Map();
    for (const abs of inputs){
        const base = baseOf.get(abs);
        if (counts.get(base) === 1) {
            out.set(abs, base);
        } else {
            const rel = abs.startsWith(root) ? abs.slice(root.length) : abs;
            const h = createHash('sha256').update(rel, 'utf8').digest('hex').slice(0, 8);
            out.set(abs, `${base}-${h}`);
        }
    }
    return out;
}
function extname(path) {
    const m = /(\.[^.\\/]+)$/.exec(path);
    return m?.[1] ?? '';
}
function deriveDocTitle(path, md) {
    for (const raw of md.split('\n')){
        const line = raw.replace(/^\uFEFF/, '').trim();
        if (!line) continue;
        if (line.startsWith('#')) {
            const title = line.replace(/^#{1,6}\s+/, '').trim();
            return title || basename(path, extname(path));
        }
        break;
    }
    return basename(path, extname(path));
}
function tokenizeBody(canonical) {
    const parts = [];
    for (const raw of canonical.split('\n')){
        const line = raw.trim();
        let plain = line.replace(/^#{1,6}\s+/, '');
        plain = plain.replace(/`([^`]*)`/g, '$1');
        plain = plain.replace(/\[(.*?)\]\((.*?)\)/g, '[$1]');
        plain = plain.replaceAll('**', '').replaceAll('__', '').replaceAll('*', '');
        parts.push(ftsTokens(plain).join(' '));
    }
    return parts.join(' ');
}
export function normalizeCanonicalText(text) {
    let value = text.normalize('NFKC').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!value.endsWith('\n')) value += '\n';
    return value;
}
function extractHeadings(text) {
    const entries = [];
    for (const line of text.split('\n')){
        const m = /^(#{1,6})\s+(.+)/.exec(line.trimStart());
        if (m) {
            entries.push({
                title: m[2]?.trim() ?? '',
                level: m[1]?.length ?? 0
            });
        }
    }
    return entries;
}
function frontmatterKbNode(opts) {
    const j = (v)=>JSON.stringify(v);
    return [
        '---',
        `doc_id: ${j(opts.docId)}`,
        `doc_title: ${j(opts.docTitle)}`,
        `source_file: ${j(opts.sourceFile)}`,
        `node_id: ${j(opts.nodeId)}`,
        `kind: ${j(opts.kind)}`,
        `label: ${j(opts.label)}`,
        `title: ${j(opts.title)}`,
        `parent_id: ${j(opts.parentId)}`,
        `ref_path: ${j(opts.refPath)}`,
        '---',
        ''
    ].join('\n') + '\n';
}
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ARTIFACT_VERSION = 'kb-sieve.ts.v2';
const BUILD_STATE_FILENAME = 'build_state.json';
function loadBuildState(target) {
    try {
        const data = JSON.parse(readFileSync(join(target, BUILD_STATE_FILENAME), 'utf8'));
        if (data.artifact_version !== ARTIFACT_VERSION) return null;
        if (typeof data.documents !== 'object' || data.documents === null) return null;
        return data;
    } catch  {
        return null;
    }
}
function sha256Hex(text) {
    if (typeof text === 'string') {
        return createHash('sha256').update(text, 'utf8').digest('hex');
    }
    return createHash('sha256').update(text).digest('hex');
}
async function sourceFingerprint(abs) {
    const data = await readFile(abs);
    return sha256Hex(data);
}
export async function buildSkill(opts) {
    if (!SKILL_NAME_RE.test(opts.skillName)) {
        throw new BuildError(`Invalid skill name "${opts.skillName}": lowercase letters/digits/hyphens only (e.g. my-books).`);
    }
    if (opts.inputs.length === 0) throw new BuildError('No inputs: pass at least one .md/.txt/.docx/.pdf file');
    const outDir = resolve(opts.outDir);
    const target = join(outDir, opts.skillName);
    const workers = Math.max(1, Math.min(8, opts.workers ?? 4));
    const targetExists = existsSync(target);
    if (targetExists && !opts.force && !existsSync(join(target, BUILD_STATE_FILENAME))) {
        throw new BuildError(`Output already exists without a build state: ${target} (pass force: true to overwrite)`);
    }
    await mkdir(outDir, {
        recursive: true
    });
    const tmp = await mkdtemp(join(outDir, `.${opts.skillName}.tmp-`));
    const stats = {
        unchanged: 0,
        changed: 0,
        added: 0,
        removed: 0,
        failed: 0
    };
    const errors = [];
    const generatedAt = new Date().toISOString();
    try {
        const inputs = opts.inputs.map((p)=>resolve(p));
        const docIdByPath = assignDocIds(inputs);
        const plan = inputs.map((abs)=>({
                abs,
                docId: docIdByPath.get(abs)
            }));
        const previous = !opts.force ? loadBuildState(target) : null;
        const indexStale = previous !== null && (previous.index_version ?? 0) < INDEX_VERSION;
        const useIncremental = previous !== null && targetExists && !indexStale;
        const stateByPath = new Map();
        if (useIncremental && previous) {
            for (const [docId, versions] of Object.entries(previous.documents)){
                for (const [sv, entry] of Object.entries(versions)){
                    stateByPath.set(resolve(entry.source_path), [
                        docId,
                        sv,
                        entry
                    ]);
                }
            }
        }
        const inputPaths = new Set(plan.map((p)=>p.abs));
        const removedDocs = [];
        if (useIncremental && previous) {
            for (const [docId, versions] of Object.entries(previous.documents)){
                for (const [sv, entry] of Object.entries(versions)){
                    const abs = resolve(entry.source_path);
                    if (!inputPaths.has(abs)) {
                        removedDocs.push([
                            docId,
                            sv
                        ]);
                    } else if (docIdByPath.get(abs) !== docId) {
                        removedDocs.push([
                            docId,
                            sv
                        ]);
                    }
                }
            }
            stats.removed = removedDocs.length;
        }
        const finalDocs = [];
        const recomputedKeys = new Set();
        const dbTarget = join(tmp, 'kb.sqlite');
        if (useIncremental && targetExists) {
            copyFileSync(join(target, 'kb.sqlite'), dbTarget);
        }
        const conn = openKbForWrite(dbTarget);
        let finalized = false;
        try {
            if (removedDocs.length > 0) {
                conn.exec('BEGIN');
                for (const [docId] of removedDocs){
                    deleteDoc(conn, docId);
                }
                conn.exec('COMMIT');
            }
            let cursor = 0;
            const run = async ()=>{
                for(;;){
                    const i = cursor++;
                    if (i >= plan.length) return;
                    const { abs, docId } = plan[i];
                    try {
                        const entryByPath = useIncremental ? stateByPath.get(abs) : undefined;
                        if (entryByPath) {
                            const [, sv, entry] = entryByPath;
                            if (entry.source_path === abs && await sourceFingerprint(abs) === entry.source_fingerprint) {
                                finalDocs.push({
                                    docId,
                                    title: entry.doc_title,
                                    sourceFile: basename(abs),
                                    sourcePath: abs,
                                    docHash: entry.doc_hash,
                                    sourceVersion: sv
                                });
                                stats.unchanged += 1;
                                continue;
                            }
                        }
                        const md = await extractToMarkdown(abs);
                        const canonical = normalizeCanonicalText(md);
                        const title = deriveDocTitle(abs, canonical);
                        const docHash = sha256Hex(md);
                        const sourceVersion = deriveSourceVersion(basename(abs, extname(abs)), title);
                        const wasIndexed = entryByPath !== undefined;
                        const doc = {
                            docId,
                            title,
                            sourceFile: basename(abs),
                            sourcePath: abs,
                            docHash,
                            sourceVersion,
                            canonical,
                            bodyText: ''
                        };
                        doc.bodyText = await writeReferences(tmp, doc);
                        if (useIncremental) {
                            const refTargetDir = join(target, 'references', docId);
                            await rm(refTargetDir, {
                                recursive: true,
                                force: true
                            });
                            await mkdir(dirname(refTargetDir), {
                                recursive: true
                            });
                            await rename(join(tmp, 'references', docId), refTargetDir);
                        }
                        if (wasIndexed) {
                            conn.exec('BEGIN');
                            deleteDoc(conn, docId);
                            conn.exec('COMMIT');
                        }
                        writeDoc(conn, {
                            docId,
                            docTitle: title,
                            sourceFile: basename(abs),
                            sourcePath: abs,
                            docHash,
                            sourceVersion,
                            isActive: true,
                            body: tokenizeBody(canonical),
                            bodyText: doc.bodyText,
                            canonicalLineCount: canonical.endsWith('\n') ? canonical.split('\n').length - 1 : canonical.split('\n').length
                        });
                        finalDocs.push({
                            docId,
                            title,
                            sourceFile: basename(abs),
                            sourcePath: abs,
                            docHash,
                            sourceVersion
                        });
                        recomputedKeys.add(docId + '\u0000' + sourceVersion);
                        if (wasIndexed) stats.changed += 1;
                        else stats.added += 1;
                        doc.canonical = '';
                        doc.bodyText = '';
                    } catch (error) {
                        errors.push(`${abs}: ${error.message}`);
                        stats.failed += 1;
                    }
                }
            };
            await Promise.all(Array.from({
                length: Math.min(workers, plan.length)
            }, ()=>run()));
            finalDocs.sort((x, y)=>x.docId < y.docId ? -1 : x.docId > y.docId ? 1 : 0);
            await writeFile(join(tmp, 'manifest.json'), JSON.stringify({
                skill_name: opts.skillName,
                title: opts.title,
                generated_at: generatedAt,
                docs: finalDocs.map((d)=>({
                        doc_id: d.docId,
                        title: d.title,
                        source_file: d.sourceFile,
                        source_path: d.sourcePath,
                        doc_hash: d.docHash,
                        source_version: d.sourceVersion,
                        active_version: true
                    }))
            }, null, 2) + '\n', 'utf8');
            await writeFile(join(tmp, 'SKILL.md'), renderGeneratedSkillMd({
                skillName: opts.skillName,
                title: opts.title,
                docCount: finalDocs.length,
                packDir: target
            }), 'utf8');
            const state = {
                artifact_version: ARTIFACT_VERSION,
                index_version: INDEX_VERSION,
                created_at: generatedAt,
                documents: {}
            };
            for (const d of finalDocs){
                state.documents[d.docId] ??= {};
                state.documents[d.docId][d.sourceVersion] = {
                    source_path: d.sourcePath,
                    source_fingerprint: '',
                    extracted_text_fingerprint: '',
                    doc_hash: d.docHash,
                    doc_title: d.title
                };
            }
            if (useIncremental && previous) {
                for (const d of finalDocs){
                    const prev = previous.documents[d.docId]?.[d.sourceVersion];
                    if (prev && !recomputedKeys.has(d.docId + '\u0000' + d.sourceVersion)) {
                        state.documents[d.docId][d.sourceVersion] = {
                            ...prev,
                            doc_hash: d.docHash,
                            doc_title: d.title
                        };
                    }
                }
            }
            for (const versions of Object.values(state.documents)){
                for (const entry of Object.values(versions)){
                    if (!entry.source_fingerprint) {
                        try {
                            entry.source_fingerprint = await sourceFingerprint(entry.source_path);
                        } catch  {
                            entry.source_fingerprint = '';
                        }
                    }
                }
            }
            await writeFile(join(tmp, BUILD_STATE_FILENAME), JSON.stringify(state, null, 2) + '\n', 'utf8');
            finalizeKb(conn);
            try {
                conn.exec('PRAGMA wal_checkpoint(TRUNCATE)');
            } catch  {}
            conn.close();
            finalized = true;
        } finally{
            if (!finalized) conn.close();
        }
        if (useIncremental) {
            await rename(dbTarget, join(target, 'kb.sqlite'));
            await rename(join(tmp, 'manifest.json'), join(target, 'manifest.json'));
            await rename(join(tmp, 'SKILL.md'), join(target, 'SKILL.md'));
            await rename(join(tmp, BUILD_STATE_FILENAME), join(target, BUILD_STATE_FILENAME));
            await rm(tmp, {
                recursive: true,
                force: true
            });
        } else {
            await rm(target, {
                recursive: true,
                force: true
            });
            await rename(tmp, target);
        }
        if (finalDocs.length === 0) {
            throw new BuildError(`No documents could be extracted (${errors.length} failed): ${errors.join('; ')}`);
        }
        {
            const finalIds = new Set(finalDocs.map((d)=>d.docId));
            const refsRoot = join(target, 'references');
            try {
                const entries = await readdir(refsRoot, {
                    withFileTypes: true
                });
                for (const e of entries){
                    if (e.isDirectory() && !finalIds.has(e.name)) {
                        await rm(join(refsRoot, e.name), {
                            recursive: true,
                            force: true
                        });
                    }
                }
            } catch  {}
        }
        return {
            skillRoot: target,
            skillName: opts.skillName,
            title: opts.title,
            docCount: finalDocs.length,
            docIds: finalDocs.map((d)=>d.docId),
            errors,
            generatedAt,
            stats
        };
    } catch (error) {
        await rm(tmp, {
            recursive: true,
            force: true
        }).catch(()=>{});
        throw error;
    }
}
async function writeReferences(packRoot, d) {
    const docDir = join(packRoot, 'references', d.docId);
    await mkdir(docDir, {
        recursive: true
    });
    const rel = `references/${d.docId}/doc.md`;
    const headings = extractHeadings(d.canonical);
    const lineCount = d.canonical.endsWith('\n') ? d.canonical.split('\n').length - 1 : d.canonical.split('\n').length;
    const charCount = d.canonical.length;
    const bodyLines = [
        `# ${d.title}\n`,
        ''
    ];
    if (headings.length > 0) {
        bodyLines.push('## 目录\n');
        for (const h of headings){
            bodyLines.push(`${'  '.repeat(h.level - 1)}- ${h.title}`);
        }
        bodyLines.push('');
    }
    bodyLines.push('## 统计\n');
    bodyLines.push(`- 行数: ${lineCount}`);
    bodyLines.push(`- 字符数: ${charCount}`);
    bodyLines.push('');
    bodyLines.push('---\n');
    bodyLines.push('');
    bodyLines.push(d.canonical.replace(/\s+$/, ''));
    bodyLines.push('');
    const docMd = frontmatterKbNode({
        docId: d.docId,
        docTitle: d.title,
        sourceFile: d.sourceFile,
        nodeId: `${d.docId}:doc`,
        kind: 'doc',
        label: d.docId,
        title: d.title,
        parentId: '',
        refPath: rel
    }) + bodyLines.join('\n') + '\n';
    const metadata = [
        `# ${d.title}`,
        '',
        `- 源文件：\`${d.sourceFile}\``,
        `- 源路径：\`${d.sourcePath}\``,
        `- 版本：\`${d.sourceVersion}\``,
        `- 文档哈希：\`${d.docHash}\``,
        '- 解析器：`whole_doc`',
        ''
    ].join('\n');
    const structure = JSON.stringify({
        doc_id: d.docId,
        doc_title: d.title,
        source_file: d.sourceFile,
        source_path: d.sourcePath,
        source_version: d.sourceVersion,
        selected_parser: 'whole_doc',
        runner_ups: [],
        selected_report: {
            mode: 'whole_document',
            stats: {
                line_count: lineCount,
                char_count: charCount,
                heading_count: headings.length
            }
        }
    }, null, 2) + '\n';
    await writeFile(join(docDir, 'doc.md'), docMd, 'utf8');
    await writeFile(join(docDir, 'metadata.md'), metadata, 'utf8');
    await writeFile(join(docDir, 'structure_report.json'), structure, 'utf8');
    return docMd;
}
