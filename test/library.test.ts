/**
 * End-to-end verification for src/library.ts + src/meta.ts. Pure local run
 * (Node 24 strips the types, no build step, no DSH host):
 *
 *   node test/library.test.ts
 *
 * Each incremental scenario gets its OWN pack, so the assertions describe this
 * layer's semantics (force vs incremental, four-state counters, rebuilt,
 * excludes, trust, sidecar) rather than build.ts's internal fingerprint
 * bookkeeping. The final probe prints the known build.ts fingerprint-churn
 * observation without failing on it (build.ts is outside this task's scope).
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { defaultLibraries, ensureLibrary, resolveLibrary, scanDocuments } from '../src/library.ts'
import { loadMeta, saveMeta, trustOf } from '../src/meta.ts'
import { runQuery } from '../src/query.ts'

const KEEP_TMP = process.env.KEEP_TMP === '1'
const root = mkdtempSync(join(tmpdir(), 'dsh-kb-library-test-'))
let passed = 0
const failures: string[] = []

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed += 1
    console.log('PASS  ' + name)
  } catch (error) {
    failures.push(name + ': ' + (error as Error).message)
    console.log('FAIL  ' + name + '\n      ' + (error as Error).message)
  }
}

function writeDoc(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

function scratch(name: string): { docRoot: string; cfg: { id: string; roots: string[]; packRoot: string } } {
  const docRoot = join(root, 'src-' + name)
  mkdirSync(docRoot, { recursive: true })
  return { docRoot, cfg: { id: 'project', roots: [docRoot], packRoot: join(root, 'packs', name) } }
}

const A_MD = '# 混凝土结构设计规范\n\n本规范规定了混凝土结构设计的基本原则。\n'
  + '钢筋混凝土构件应满足承载力、裂缝控制与耐久性要求。\n'
  + '混凝土强度等级应按立方体抗压强度标准值确定。\n'
const B_MD = '# 钢结构设计标准\n\n钢结构构件的连接方式与稳定性验算要求。\n'
  + '焊缝质量等级应符合规范规定，高强度螺栓应施加预拉力。\n'
const C_MD = '# 建筑抗震设计规范\n\n抗震设防烈度与地震作用的计算方法。\n'
  + '结构抗震验算应采用两阶段设计方法。\n'

function writeThreeDocs(docRoot: string): void {
  writeDoc(join(docRoot, 'a.md'), A_MD)
  writeDoc(join(docRoot, 'b.md'), B_MD)
  writeDoc(join(docRoot, 'c.md'), C_MD)
}

function readManifest(packRoot: string): { docs: Array<{ doc_id: string; title: string; source_path: string }> } {
  return JSON.parse(readFileSync(join(packRoot, 'manifest.json'), 'utf8')) as {
    docs: Array<{ doc_id: string; title: string; source_path: string }>
  }
}

function manifestIds(packRoot: string): string[] {
  return readManifest(packRoot).docs.map((d) => d.doc_id).sort()
}

function zeroStats(s: { added: number; changed: number; unchanged: number; removed: number; failed: number }): boolean {
  return s.added === 0 && s.changed === 0 && s.unchanged === 0 && s.removed === 0 && s.failed === 0
}

// ── A: empty library, first build, incremental, changed doc, Chinese query ──
const emptyRoot = join(root, 'empty-src')
mkdirSync(emptyRoot, { recursive: true })
const emptyPack = join(root, 'packs-empty', 'project')

await check('empty library is a no-op (no pack, zero counters)', async () => {
  const result = await ensureLibrary({ id: 'project', roots: [emptyRoot], packRoot: emptyPack })
  assert.equal(result.docCount, 0)
  assert.equal(result.rebuilt, false)
  assert.ok(zeroStats(result.stats), 'stats should all be zero: ' + JSON.stringify(result.stats))
  assert.equal(result.dbPath, join(emptyPack, 'kb.sqlite'))
  assert.equal(existsSync(result.dbPath), false, 'no kb.sqlite must be created for an empty library')
  assert.equal(existsSync(emptyPack), false, 'no pack dir must be created for an empty library')
  assert.ok(Number.isFinite(result.ms) && result.ms >= 0, 'ms must be a finite non-negative number')
})

const a = scratch('alpha')
writeThreeDocs(a.docRoot)
let first: Awaited<ReturnType<typeof ensureLibrary>>

await check('first build indexes 3 markdown docs (force build)', async () => {
  first = await ensureLibrary(a.cfg)
  assert.equal(first.docCount, 3)
  assert.equal(first.rebuilt, true)
  assert.equal(first.stats.added, 3)
  assert.equal(first.stats.changed, 0)
  assert.equal(first.stats.unchanged, 0)
  assert.equal(first.stats.removed, 0)
  assert.equal(first.stats.failed, 0)
  assert.equal(first.packRoot, resolve(a.cfg.packRoot))
  assert.equal(first.dbPath, join(resolve(a.cfg.packRoot), 'kb.sqlite'))
  assert.equal(existsSync(first.dbPath), true, 'kb.sqlite must exist')
  assert.equal(existsSync(join(a.cfg.packRoot, 'build_state.json')), true, 'build_state.json must exist')
  assert.equal(existsSync(join(a.cfg.packRoot, 'manifest.json')), true, 'manifest.json must exist')
  assert.equal(existsSync(join(a.cfg.packRoot, 'SKILL.md')), true, 'SKILL.md must exist')
  assert.deepEqual(readdirSync(join(a.cfg.packRoot, 'references')).sort(), ['a', 'b', 'c'], 'one references/ dir per doc')
  assert.ok(first.ms > 0, 'ms should be positive for a real build')
})

await check('manifest maps doc_id -> source_path (meta relies on it)', () => {
  const docs = readManifest(a.cfg.packRoot).docs
  assert.equal(docs.length, 3)
  for (const doc of docs) {
    assert.ok(doc.source_path.startsWith(a.docRoot), 'source_path must be absolute inside the root: ' + doc.source_path)
    assert.ok(doc.doc_id.length > 0 && doc.title.length > 0)
  }
})

await check('Chinese query hits the right doc through runQuery', () => {
  const hit = runQuery(a.cfg.packRoot, '混凝土')
  assert.notEqual(hit.status, 'no_hits', 'query for 混凝土 must not be no_hits (error: ' + (hit.error ?? '-') + ')')
  assert.ok(hit.results.length > 0, 'expected at least one result')
  assert.equal(hit.results[0]!.doc_id, 'a', 'top result should be a.md, got ' + hit.results[0]!.doc_id)
  assert.ok(hit.results[0]!.matches.some((m) => m.text.includes('混凝土')), 'matched line must contain 混凝土')
  const hit2 = runQuery(a.cfg.packRoot, '抗震')
  assert.notEqual(hit2.status, 'no_hits')
  assert.equal(hit2.results[0]!.doc_id, 'c', 'top result for 抗震 should be c.md, got ' + hit2.results[0]!.doc_id)
  console.log('      runQuery(混凝土) -> ' + hit.status + ', ' + hit.results.length + ' hit(s), top=' + hit.results[0]!.doc_id)
})

await check('second build is incremental and reports unchanged', async () => {
  const second = await ensureLibrary(a.cfg)
  assert.equal(second.docCount, 3)
  assert.equal(second.rebuilt, false)
  assert.equal(second.stats.unchanged, 3)
  assert.equal(second.stats.added, 0)
  assert.equal(second.stats.changed, 0)
  assert.equal(second.stats.removed, 0)
  assert.equal(second.stats.failed, 0)
})

await check('modified source is reported as changed', async () => {
  writeDoc(join(a.docRoot, 'a.md'), A_MD + '混凝土保护层厚度应按环境类别确定。\n')
  const third = await ensureLibrary(a.cfg)
  assert.equal(third.docCount, 3)
  assert.equal(third.rebuilt, true)
  assert.equal(third.stats.changed, 1)
  assert.equal(third.stats.unchanged, 2)
  assert.equal(third.stats.added, 0)
  assert.equal(third.stats.removed, 0)
})

// ── B: scan excludes (fresh pack, so nothing is stale) ──────────────────────
const b = scratch('beta')
writeThreeDocs(b.docRoot)

await check('scan excludes junk dirs and >2MB files; junk does not rebuild', async () => {
  const initial = await ensureLibrary(b.cfg)
  assert.equal(initial.stats.added, 3)
  writeDoc(join(b.docRoot, 'node_modules', 'dep', 'x.md'), '# dep\n\nshould not be indexed\n')
  writeDoc(join(b.docRoot, '.hidden', 'y.md'), '# hidden\n\nshould not be indexed\n')
  writeDoc(join(b.docRoot, '.obsidian-backup-2024', 'z.md'), '# backup\n\nshould not be indexed\n')
  writeDoc(join(b.docRoot, 'build', 'w.md'), '# build\n\nshould not be indexed\n')
  writeDoc(join(b.docRoot, 'dist', 'v.md'), '# dist\n\nshould not be indexed\n')
  writeDoc(join(b.docRoot, 'big.md'), 'x'.repeat(2 * 1024 * 1024 + 1024))
  writeDoc(join(b.docRoot, 'ignored.png'), 'not markdown')
  const inputs = await scanDocuments(b.cfg)
  assert.equal(inputs.length, 3, 'expected exactly the 3 real docs, got: ' + inputs.join(', '))
  assert.deepEqual(inputs.map((p) => p.split(/[\\/]/).pop()), ['a.md', 'b.md', 'c.md'])
  assert.deepEqual(inputs, inputs.slice().sort(), 'inputs must be sorted deterministically')
  const after = await ensureLibrary(b.cfg)
  assert.equal(after.docCount, 3, 'junk files must not become docs')
  assert.equal(after.rebuilt, false)
  assert.equal(after.stats.unchanged, 3)
  assert.equal(after.stats.added, 0)
})

await check('opts.force rebuilds a complete pack from scratch', async () => {
  const forced = await ensureLibrary(b.cfg, { force: true })
  assert.equal(forced.docCount, 3)
  assert.equal(forced.rebuilt, true)
  assert.equal(forced.stats.added, 3)
  assert.equal(forced.stats.unchanged, 0)
  const back = await ensureLibrary(b.cfg)
  assert.equal(back.rebuilt, false)
  assert.equal(back.stats.unchanged, 3)
})

// ── C: added docs + trust metadata sidecar ──────────────────────────────────
const c = scratch('gamma')
writeThreeDocs(c.docRoot)

await check('newly discovered docs are added (added=3, unchanged=3)', async () => {
  const initial = await ensureLibrary(c.cfg)
  assert.equal(initial.stats.added, 3)
  writeDoc(join(c.docRoot, 'sources', 'source-crawl-001.md'), '# 抓取快照\n\n外部网页抓取内容，未经审核。\n')
  writeDoc(join(c.docRoot, 'sources', 'trusted-explicit.md'),
    '---\ntrust: trusted\nkind: memo\nsource_url: https://example.com/curve\n---\n\n# 审核过的摘录\n\n已审核内容。\n')
  writeDoc(join(c.docRoot, 'notes', 'sealed.md'), '---\ntrust: untrusted\n---\n\n# 未审核笔记\n\n仍在讨论中的内容。\n')
  const result = await ensureLibrary(c.cfg)
  assert.equal(result.docCount, 6)
  assert.equal(result.rebuilt, true)
  assert.equal(result.stats.added, 3)
  assert.equal(result.stats.unchanged, 3)
  assert.equal(result.stats.changed, 0)
  assert.deepEqual(manifestIds(c.cfg.packRoot), ['a', 'b', 'c', 'sealed', 'source-crawl-001', 'trusted-explicit'])
})

await check('loadMeta synthesizes docId -> trust from manifest + frontmatter', () => {
  const meta = loadMeta(c.cfg.packRoot)
  const ids = Object.keys(meta).sort()
  assert.equal(ids.length, 6, 'expected 6 metadata entries, got: ' + ids.join(', '))
  assert.deepEqual(ids, ['a', 'b', 'c', 'sealed', 'source-crawl-001', 'trusted-explicit'])
  assert.equal(meta['a']!.trust, 'trusted', 'ordinary doc is trusted')
  assert.equal(meta['source-crawl-001']!.trust, 'untrusted', '/sources/ path + source- id is untrusted')
  assert.equal(meta['trusted-explicit']!.trust, 'trusted', 'explicit frontmatter trust wins over /sources/ path')
  assert.equal(meta['trusted-explicit']!.kind, 'memo')
  assert.equal(meta['trusted-explicit']!.sourceUrl, 'https://example.com/curve')
  assert.equal(meta['sealed']!.trust, 'untrusted', 'explicit frontmatter untrusted wins on a normal path')
  for (const id of ids) assert.ok(meta[id]!.capturedAt.length > 0, id + ' must have a capturedAt')
  assert.equal(trustOf(meta, 'a'), 'trusted')
  assert.equal(trustOf(meta, 'source-crawl-001'), 'untrusted')
  assert.equal(trustOf(meta, 'source-guess-2'), 'untrusted', 'unknown source- id is untrusted')
  assert.equal(trustOf({}, 'b'), 'trusted', 'empty meta falls back to trusted')
})

await check('saveMeta writes an atomic sidecar that overrides heuristics', () => {
  const meta = loadMeta(c.cfg.packRoot)
  meta['a'] = { ...meta['a']!, trust: 'untrusted' }
  meta['custom-new'] = { docId: 'custom-new', trust: 'untrusted', capturedAt: '2026-01-01T00:00:00.000Z' }
  saveMeta(c.cfg.packRoot, meta)
  const file = join(c.cfg.packRoot, 'doc_meta.json')
  assert.equal(existsSync(file), true, 'doc_meta.json must exist')
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { docId: string; trust: string }>
  assert.equal(raw['a']!.trust, 'untrusted')
  assert.equal(raw['custom-new']!.docId, 'custom-new')
  assert.deepEqual(Object.keys(raw), Object.keys(raw).slice().sort(), 'sidecar keys are sorted')
  const tmpLeft = readdirSync(c.cfg.packRoot).filter((name) => name.startsWith('.doc_meta.json.tmp-'))
  assert.deepEqual(tmpLeft, [], 'no temp sidecar file may be left behind')
  const reloaded = loadMeta(c.cfg.packRoot)
  assert.equal(reloaded['a']!.trust, 'untrusted', 'sidecar entry must override the path heuristic')
  assert.equal(reloaded['custom-new']!.trust, 'untrusted')
  assert.equal(reloaded['b']!.trust, 'trusted')
})

await check('loadMeta tolerates a missing pack (returns {})', () => {
  assert.deepEqual(loadMeta(join(root, 'no-such-pack')), {})
})

// ── D: removed docs ────────────────────────────────────────────────────────
const d = scratch('delta')
writeThreeDocs(d.docRoot)

await check('deleted source is reported as removed', async () => {
  const initial = await ensureLibrary(d.cfg)
  assert.equal(initial.stats.added, 3)
  rmSync(join(d.docRoot, 'c.md'))
  const result = await ensureLibrary(d.cfg)
  assert.equal(result.docCount, 2)
  assert.equal(result.rebuilt, true)
  assert.equal(result.stats.removed, 1)
  assert.equal(result.stats.unchanged, 2)
  assert.equal(result.stats.added, 0)
  assert.equal(result.stats.changed, 0)
  assert.deepEqual(manifestIds(d.cfg.packRoot), ['a', 'b'])
})

// ── E: pack without build_state.json must be rebuilt, not rejected ───────────
const e = scratch('epsilon')
writeThreeDocs(e.docRoot)

await check('missing build_state.json triggers a forced rebuild (no BuildError)', async () => {
  const initial = await ensureLibrary(e.cfg)
  assert.equal(initial.stats.added, 3)
  rmSync(join(e.cfg.packRoot, 'build_state.json'))
  const result = await ensureLibrary(e.cfg)
  assert.equal(result.rebuilt, true)
  assert.equal(result.docCount, 3, 'all 3 docs must be rebuilt, got ' + result.docCount)
  assert.equal(result.stats.added, 3)
  assert.equal(result.stats.failed, 0)
  assert.equal(existsSync(join(e.cfg.packRoot, 'build_state.json')), true)
  const again = await ensureLibrary(e.cfg)
  assert.equal(again.rebuilt, false)
  assert.equal(again.stats.unchanged, 3)
})

// ── defaults / resolution / container-root scanning ─────────────────────────
const projectRoot = join(root, 'proj')
const dshHome = join(root, 'dshhome')
writeDoc(join(projectRoot, '.trellis', 't.md'), '# 项目约定\n\n项目知识库的约定说明。\n')
writeDoc(join(projectRoot, 'docs', 'd.md'), '# 项目文档\n\n设计文档正文。\n')
writeDoc(join(projectRoot, 'README.md'), '# 项目说明\n\n散落在项目根目录的说明文件。\n')
writeDoc(join(projectRoot, 'docs', 'obsidian-backup-2024', 'b.md'), '# 备份\n\n不应被索引。\n')
writeDoc(join(projectRoot, '.hidden-root.md'), '# 隐藏\n\n不应被索引。\n')
writeDoc(join(projectRoot, 'src', 'deep.md'), '# 深层代码文档\n\n不应被项目知识库索引。\n')
writeDoc(join(projectRoot, 'node_modules', 'x.md'), '# dep\n\n不应被索引。\n')
writeDoc(join(dshHome, 'memory', 'memories', 'p.md'), '# 个人记忆\n\n用户偏好记录。\n')

await check('defaultLibraries builds project/personal configs', () => {
  const libs = defaultLibraries({ projectRoot, dshHome })
  assert.equal(libs.length, 2)
  const project = libs[0]!
  assert.equal(project.id, 'project')
  assert.equal(project.packRoot, resolve(join(projectRoot, '.dsh-kb', 'project')))
  assert.deepEqual(project.roots, [
    resolve(join(projectRoot, '.trellis')),
    resolve(join(projectRoot, 'docs')),
  ], 'the project root itself must NOT be a scan root')
  assert.deepEqual(project.files, [resolve(join(projectRoot, 'README.md'))],
    'loose root *.md files are collected explicitly via files')
  const personal = libs[1]!
  assert.equal(personal.id, 'personal')
  assert.equal(personal.packRoot, resolve(join(dshHome, 'trellis', 'packs', 'personal')))
  assert.deepEqual(personal.roots, [resolve(join(dshHome, 'memory', 'memories'))])
})

await check('explicit files are unioned with the roots scan and deduped', async () => {
  const u = scratch('union')
  writeDoc(join(u.docRoot, 'a.md'), '# 库内文档\n\n正文。\n')
  const extra = join(root, 'outside', 'extra.md')
  writeDoc(extra, '# 外部单文件\n\n显式收录的内容。\n')
  const withFiles = { ...u.cfg, files: [extra, join(u.docRoot, 'a.md')] }
  const inputs = await scanDocuments(withFiles)
  assert.deepEqual(inputs.map((p) => p.split(/[\\/]/).pop()).sort(), ['a.md', 'extra.md'],
    'files must be unioned with the roots scan and deduped: ' + inputs.join(', '))
  const result = await ensureLibrary(withFiles)
  assert.equal(result.docCount, 2, 'both the scanned and the explicit file must be indexed')
  // Backward compatible: no files => roots only.
  const rootsOnly = await scanDocuments(u.cfg)
  assert.deepEqual(rootsOnly.map((p) => p.split(/[\\/]/).pop()), ['a.md'])
})

await check('resolveLibrary resolves built-ins and custom ids', () => {
  const project = resolveLibrary('project', { projectRoot, dshHome })
  assert.equal(project.packRoot, resolve(join(projectRoot, '.dsh-kb', 'project')))
  assert.equal(project.roots.length, 2)
  assert.equal(project.files.length, 1)
  const personal = resolveLibrary('personal', { projectRoot, dshHome })
  assert.deepEqual(personal.roots, [resolve(join(dshHome, 'memory', 'memories'))])
  const custom = resolveLibrary('team-docs', { projectRoot, dshHome })
  assert.equal(custom.id, 'team-docs')
  assert.deepEqual(custom.roots, [])
  assert.equal(custom.packRoot, resolve(join(dshHome, 'trellis', 'packs', 'team-docs')))
  assert.throws(() => resolveLibrary('Bad Id', { projectRoot, dshHome }), /Unknown library/)
})

await check('project library indexes .trellis + docs + loose root files only', async () => {
  const project = resolveLibrary('project', { projectRoot, dshHome })
  const inputs = await scanDocuments(project)
  assert.deepEqual(inputs.map((p) => p.split(/[\\/]/).pop()).sort(), ['README.md', 'd.md', 't.md'],
    'container root must not recurse into src/: ' + inputs.join(', '))
  const result = await ensureLibrary(project)
  assert.equal(result.docCount, 3)
  assert.equal(result.stats.added, 3)
  assert.equal(project.files.includes(resolve(join(projectRoot, 'README.md'))), true, 'loose root file is in files')
  assert.equal(inputs.some((p) => p.includes('obsidian-backup')), false, 'obsidian-backup* dirs are never scanned')
  const ids = manifestIds(project.packRoot)
  assert.equal(ids.includes('deep'), false, 'src/deep.md must not be indexed')
  assert.deepEqual(ids, ['d', 'readme', 't'], 'unexpected doc ids: ' + ids.join(', '))
  const hit = runQuery(project.packRoot, '项目约定')
  assert.notEqual(hit.status, 'no_hits', 'project pack query must hit (error: ' + (hit.error ?? '-') + ')')
  assert.equal(hit.results[0]!.doc_id, 't')
})

await check('personal library indexes memories', async () => {
  const personal = resolveLibrary('personal', { projectRoot, dshHome })
  const result = await ensureLibrary(personal)
  assert.equal(result.docCount, 1)
  assert.equal(result.packRoot, resolve(join(dshHome, 'trellis', 'packs', 'personal')))
  const meta = loadMeta(result.packRoot)
  assert.equal(meta['p']!.trust, 'trusted')
})

await check('invalid packRoot basename is rejected', async () => {
  await assert.rejects(
    () => ensureLibrary({ id: 'project', roots: [a.docRoot], packRoot: join(root, 'packs', 'Bad_Name') }),
    /Invalid packRoot/,
  )
})

// ── four-state convergence after a changed build (build.ts fingerprint fix) ──
await check('changed doc converges back to unchanged on the next build', async () => {
  const settled = await ensureLibrary(a.cfg)
  assert.equal(settled.rebuilt, false, 'no source change must not rebuild')
  assert.equal(settled.stats.changed, 0, 'a already-changed doc must settle, got ' + JSON.stringify(settled.stats))
  assert.equal(settled.stats.unchanged, 3)
  assert.equal(settled.stats.added, 0)
  assert.equal(settled.stats.removed, 0)
  // The state's fingerprint for a.md must match its current bytes (no churn).
  const state = JSON.parse(readFileSync(join(a.cfg.packRoot, 'build_state.json'), 'utf8')) as {
    documents: Record<string, Record<string, { source_fingerprint: string }>>
  }
  const stored = state.documents['a']?.['current']?.source_fingerprint ?? ''
  const actual = createHash('sha256').update(readFileSync(join(a.docRoot, 'a.md'))).digest('hex')
  assert.equal(stored, actual, 'build_state fingerprint for a.md must match its current bytes')
  console.log('      a.md fingerprint in build_state matches current bytes; four-state converged')
})

// ── report ─────────────────────────────────────────────────────────────────
if (!KEEP_TMP) rmSync(root, { recursive: true, force: true })
console.log('')
console.log('passed: ' + passed + ', failed: ' + failures.length)
if (failures.length > 0) {
  for (const failure of failures) console.log('  - ' + failure)
  process.exitCode = 1
}
