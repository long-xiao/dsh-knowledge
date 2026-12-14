import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { buildSkill } from './build.js';
import { acquireLock, lockPathForPack, parentLockPathForPack, readLockInfo } from './lock.js';
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 5000;
const MAX_SCAN_DEPTH = 16;
const DOC_EXTENSIONS = new Set([
    '.md',
    '.txt'
]);
const SKIP_DIR_NAMES = new Set([
    'node_modules',
    'dist',
    'build'
]);
const OBSIDIAN_BACKUP_RE = /^obsidian-backup/i;
const DB_FILENAME = 'kb.sqlite';
const REFERENCES_DIRNAME = 'references';
const BUILD_STATE_FILENAME = 'build_state.json';
const MANIFEST_FILENAME = 'manifest.json';
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function pathKey(p) {
    return process.platform === 'win32' ? p.toLowerCase() : p;
}
function isInsideDir(child, parent) {
    const rel = relative(parent, child);
    return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}
function isSkippedDirName(name) {
    if (name.startsWith('.')) return true;
    if (OBSIDIAN_BACKUP_RE.test(name)) return true;
    return SKIP_DIR_NAMES.has(name);
}
async function walkRoot(root, maxDepth, state) {
    const stack = [
        {
            dir: root,
            depth: 0
        }
    ];
    while(stack.length > 0 && !state.truncated){
        const frame = stack.pop();
        let entries;
        try {
            entries = await readdir(frame.dir, {
                withFileTypes: true
            });
        } catch  {
            continue;
        }
        entries.sort((x, y)=>x.name < y.name ? -1 : x.name > y.name ? 1 : 0);
        for (const entry of entries){
            if (state.truncated) break;
            if (entry.isSymbolicLink()) continue;
            const abs = join(frame.dir, entry.name);
            if (entry.isDirectory()) {
                if (frame.depth >= maxDepth) continue;
                if (isSkippedDirName(entry.name)) continue;
                stack.push({
                    dir: abs,
                    depth: frame.depth + 1
                });
                continue;
            }
            if (!entry.isFile()) continue;
            if (!DOC_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
            if (state.inputs.length >= MAX_FILES) {
                state.truncated = true;
                break;
            }
            let size = 0;
            try {
                size = (await stat(abs)).size;
            } catch  {
                continue;
            }
            if (size > MAX_FILE_BYTES) {
                state.skippedLarge += 1;
                continue;
            }
            const key = pathKey(abs);
            if (state.seen.has(key)) continue;
            state.seen.add(key);
            state.inputs.push(abs);
        }
    }
}
function normalizeRoots(roots) {
    const out = [];
    const seen = new Set();
    for (const raw of roots){
        if (typeof raw !== 'string' || raw.length === 0) continue;
        const abs = resolve(raw);
        const key = pathKey(abs);
        if (seen.has(key)) continue;
        seen.add(key);
        if (!existsSync(abs)) continue;
        out.push(abs);
    }
    return out;
}
export async function scanDocuments(cfg) {
    const roots = normalizeRoots(cfg.roots ?? []);
    const shallow = new Set();
    for (const root of roots){
        for (const other of roots){
            if (other !== root && isInsideDir(other, root)) {
                shallow.add(pathKey(root));
                break;
            }
        }
    }
    const state = {
        inputs: [],
        seen: new Set(),
        truncated: false,
        skippedLarge: 0
    };
    for (const root of roots){
        if (state.truncated) break;
        const maxDepth = shallow.has(pathKey(root)) ? 0 : MAX_SCAN_DEPTH;
        await walkRoot(root, maxDepth, state);
    }
    for (const raw of cfg.files ?? []){
        if (typeof raw !== 'string' || raw.length === 0) continue;
        if (state.inputs.length >= MAX_FILES) break;
        const abs = resolve(raw);
        const key = pathKey(abs);
        if (state.seen.has(key)) continue;
        let info;
        try {
            info = await stat(abs);
        } catch  {
            continue;
        }
        if (!info.isFile()) continue;
        state.seen.add(key);
        state.inputs.push(abs);
    }
    state.inputs.sort((x, y)=>x < y ? -1 : x > y ? 1 : 0);
    return state.inputs;
}
function hasCompletePack(packRoot) {
    return existsSync(join(packRoot, DB_FILENAME)) && existsSync(join(packRoot, REFERENCES_DIRNAME)) && existsSync(join(packRoot, BUILD_STATE_FILENAME));
}
function manifestDocCount(packRoot) {
    try {
        const data = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8'));
        return Array.isArray(data.docs) ? data.docs.length : 0;
    } catch  {
        return 0;
    }
}
function emptyStats() {
    return {
        added: 0,
        changed: 0,
        unchanged: 0,
        removed: 0,
        failed: 0
    };
}
function libraryTitle(id) {
    if (id === 'project') return '项目知识库';
    if (id === 'personal') return '个人知识库';
    return id;
}
function lockOptionsFromEnv() {
    const opts = {};
    const timeout = Number(process.env.DSH_KB_LOCK_TIMEOUT_MS);
    if (Number.isFinite(timeout) && timeout > 0) opts.timeoutMs = timeout;
    const stale = Number(process.env.DSH_KB_LOCK_STALE_MS);
    if (Number.isFinite(stale) && stale > 0) opts.staleMs = stale;
    return opts;
}
function readManifestIndex(packRoot) {
    try {
        const data = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8'));
        if (!Array.isArray(data.docs)) return null;
        const ids = [];
        const sources = [];
        for (const doc of data.docs){
            const id = typeof doc.doc_id === 'string' ? doc.doc_id : '';
            if (!id) return null;
            ids.push(id);
            const src = typeof doc.source_path === 'string' ? doc.source_path : '';
            if (src) sources.push(src);
        }
        return {
            ids,
            sources
        };
    } catch  {
        return null;
    }
}
function readStateSources(packRoot) {
    try {
        const data = JSON.parse(readFileSync(join(packRoot, BUILD_STATE_FILENAME), 'utf8'));
        if (data.documents === null || typeof data.documents !== 'object') return null;
        const sources = [];
        for (const versions of Object.values(data.documents)){
            if (versions === null || typeof versions !== 'object') return null;
            for (const entry of Object.values(versions)){
                const src = entry?.source_path;
                if (typeof src === 'string' && src.length > 0) sources.push(src);
            }
        }
        return sources;
    } catch  {
        return null;
    }
}
export async function checkPackHealth(packRoot) {
    const dbPath = join(packRoot, DB_FILENAME);
    if (!existsSync(dbPath)) return {
        ok: true,
        reason: null
    };
    let conn;
    try {
        conn = new DatabaseSync(dbPath, {
            readOnly: true
        });
        conn.exec('PRAGMA busy_timeout = 1000');
    } catch (error) {
        return {
            ok: false,
            reason: 'kb.sqlite unreadable: ' + error.message
        };
    }
    try {
        const manifest = readManifestIndex(packRoot);
        if (manifest === null) return {
            ok: false,
            reason: 'manifest.json is missing or malformed'
        };
        const refsRoot = join(packRoot, REFERENCES_DIRNAME);
        if (manifest.ids.length > 0 && !existsSync(refsRoot)) {
            return {
                ok: false,
                reason: 'references/ is missing while manifest.json lists documents'
            };
        }
        let refDirs = [];
        try {
            refDirs = await readdir(refsRoot);
        } catch  {
            refDirs = [];
        }
        const refSet = new Set(refDirs);
        for (const id of manifest.ids){
            if (!refSet.has(id)) return {
                ok: false,
                reason: 'references/' + id + '/ is missing from the pack'
            };
        }
        let dbIds;
        try {
            const rows = conn.prepare('SELECT DISTINCT doc_id FROM docs').all();
            dbIds = rows.map((r)=>r.doc_id);
        } catch (error) {
            return {
                ok: false,
                reason: 'kb.sqlite docs table unreadable: ' + error.message
            };
        }
        const dbSet = new Set(dbIds);
        const manifestIdSet = new Set(manifest.ids);
        for (const id of manifest.ids){
            if (!dbSet.has(id)) return {
                ok: false,
                reason: 'kb.sqlite has no row for doc ' + id
            };
        }
        for (const id of dbIds){
            if (!manifestIdSet.has(id)) return {
                ok: false,
                reason: 'kb.sqlite has doc ' + id + ' absent from manifest.json'
            };
        }
        const stateSources = readStateSources(packRoot);
        if (stateSources === null) {
            if (existsSync(join(packRoot, BUILD_STATE_FILENAME))) {
                return {
                    ok: false,
                    reason: 'build_state.json is unreadable or malformed'
                };
            }
        } else if (stateSources.length > 0) {
            const manifestSources = new Set(manifest.sources);
            const stateSourceSet = new Set(stateSources);
            for (const src of manifest.sources){
                if (!stateSourceSet.has(src)) return {
                    ok: false,
                    reason: 'build_state.json lacks ' + src
                };
            }
            for (const src of stateSources){
                if (!manifestSources.has(src)) return {
                    ok: false,
                    reason: 'build_state.json is stale: ' + src
                };
            }
        }
        return {
            ok: true,
            reason: null
        };
    } finally{
        try {
            conn.close();
        } catch  {}
    }
}
async function healPack(packRoot) {
    await rm(packRoot, {
        recursive: true,
        force: true
    });
}
export async function ensureLibrary(cfg, opts = {}) {
    const started = performance.now();
    const packRoot = resolve(cfg.packRoot);
    const skillName = basename(packRoot);
    const dbPath = join(packRoot, DB_FILENAME);
    if (!SKILL_NAME_RE.test(skillName)) {
        throw new Error('Invalid packRoot "' + packRoot + '": its basename is the skill name and must match ' + SKILL_NAME_RE.source);
    }
    const inputs = await scanDocuments(cfg);
    if (inputs.length === 0) {
        return {
            packRoot,
            dbPath,
            docCount: existsSync(join(packRoot, MANIFEST_FILENAME)) ? manifestDocCount(packRoot) : 0,
            rebuilt: false,
            stats: emptyStats(),
            ms: Math.max(0, performance.now() - started)
        };
    }
    const lockOpts = lockOptionsFromEnv();
    const parentLock = parentLockPathForPack(packRoot);
    const packLock = lockPathForPack(packRoot);
    const parent = await acquireLock(parentLock, lockOpts);
    try {
        let pack = await acquireLock(packLock, lockOpts);
        try {
            const health = await checkPackHealth(packRoot);
            if (!health.ok && health.reason !== null) {
                await healPack(packRoot);
            }
            const complete = hasCompletePack(packRoot);
            const result = await buildSkill({
                skillName,
                title: libraryTitle(cfg.id),
                inputs,
                outDir: dirname(packRoot),
                force: opts.force === true || !complete
            });
            const stats = {
                added: result.stats.added,
                changed: result.stats.changed,
                unchanged: result.stats.unchanged,
                removed: result.stats.removed,
                failed: result.stats.failed
            };
            const current = await readLockInfo(packLock);
            if (current === null || current.token !== pack.info.token) {
                await pack.release().catch(()=>{});
                pack = await acquireLock(packLock, lockOpts);
            }
            return {
                packRoot,
                dbPath,
                docCount: result.docCount,
                rebuilt: stats.added > 0 || stats.changed > 0 || stats.removed > 0,
                stats,
                ms: Math.max(0, performance.now() - started)
            };
        } finally{
            await pack.release().catch(()=>{});
        }
    } finally{
        await parent.release().catch(()=>{});
    }
}
function resolveDshHome(opts) {
    if (opts.dshHome !== undefined && opts.dshHome.length > 0) return resolve(opts.dshHome);
    const env = process.env.DSH_HOME;
    if (env !== undefined && env.trim().length > 0) return resolve(env);
    return resolve(join(homedir(), '.dsh'));
}
function addExistingDir(target, dir) {
    if (existsSync(dir)) target.push(resolve(dir));
}
function collectLooseRootDocuments(dir) {
    let entries;
    try {
        entries = readdirSync(dir, {
            withFileTypes: true
        });
    } catch  {
        return [];
    }
    const out = [];
    for (const entry of entries){
        if (!entry.isFile()) continue;
        if (entry.name.startsWith('.')) continue;
        if (extname(entry.name).toLowerCase() !== '.md') continue;
        out.push(resolve(join(dir, entry.name)));
    }
    out.sort();
    return out;
}
export function defaultLibraries(opts = {}) {
    const projectRoot = resolve(opts.projectRoot ?? process.cwd());
    const dshHome = resolveDshHome(opts);
    const projectRoots = [];
    addExistingDir(projectRoots, join(projectRoot, '.trellis'));
    addExistingDir(projectRoots, join(projectRoot, 'docs'));
    const projectFiles = collectLooseRootDocuments(projectRoot);
    const personalRoots = [];
    addExistingDir(personalRoots, join(dshHome, 'memory', 'memories'));
    addExistingDir(personalRoots, join(dshHome, 'trellis', 'memory'));
    return [
        {
            id: 'project',
            roots: projectRoots,
            files: projectFiles,
            packRoot: join(projectRoot, '.dsh-kb', 'project')
        },
        {
            id: 'personal',
            roots: personalRoots,
            packRoot: join(dshHome, 'trellis', 'packs', 'personal')
        }
    ];
}
export function resolveLibrary(id, opts = {}) {
    const libraries = defaultLibraries(opts);
    const found = libraries.find((lib)=>lib.id === id);
    if (found) return found;
    if (!SKILL_NAME_RE.test(id)) {
        throw new Error('Unknown library "' + id + '": expected ' + libraries.map((lib)=>lib.id).join(' / ') + ' or a custom id matching ' + SKILL_NAME_RE.source);
    }
    return {
        id,
        roots: [],
        packRoot: join(resolveDshHome(opts), 'trellis', 'packs', id)
    };
}
