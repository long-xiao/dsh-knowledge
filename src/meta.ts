/**
 * Per-document metadata sidecar (doc_meta.json) — the trust/provenance layer on
 * top of a built pack.
 *
 * doc_meta.json lives next to kb.sqlite inside the pack root and is keyed by
 * doc_id (the same ids buildSkill assigns and manifest.json records). Documents
 * missing from the sidecar are synthesized on read from manifest.json
 * (doc_id -> source_path) plus the source file's frontmatter, so a freshly
 * built pack already answers "is this document untrusted?" without anyone
 * seeding the sidecar first. The sidecar is never rewritten by a build; only
 * saveMeta writes it (atomic tmp + rename).
 *
 * @module @dsh-external/dsh-kb-sieve/meta
 */

import { closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter } from './tokenizer.ts'

/** Trust level a model-facing answer may rely on. */
export type Trust = 'trusted' | 'untrusted'

/** One document's sidecar entry (keyed by docId in doc_meta.json). */
export interface DocMeta {
  docId: string
  trust: Trust
  kind?: string
  sourceUrl?: string
  capturedAt: string
  supersedes?: string
}

const SIDECAR_FILENAME = 'doc_meta.json'
const MANIFEST_FILENAME = 'manifest.json'
/** Frontmatter window read from a source file (enough for the leading block). */
const MAX_FRONTMATTER_BYTES = 8192
/** Never read a source file bigger than this just to sniff frontmatter. */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024
/** Path segments that mark a document as scraped/unvetted material. */
const UNTRUSTED_PATH_SEGMENTS = ['/sources/', '/inbox/']
/** doc_id prefix assigned to scraped source snapshots. */
const UNTRUSTED_ID_PREFIX = 'source-'

function sidecarPath(packRoot: string): string {
  return join(packRoot, SIDECAR_FILENAME)
}

/** Lowercase + forward-slash copy of a path (marker matching is separator-agnostic). */
function normalizePathForMarkers(p: string): string {
  return '/' + p.replaceAll('\\', '/').toLowerCase().replace(/^\/+/, '')
}

/** Structural trust heuristic: scraped/inbox paths and "source-" ids are
 * untrusted; everything else is an ordinary document. */
export function inferTrust(docId: string, sourcePath?: string): Trust {
  if (sourcePath !== undefined && sourcePath.length > 0) {
    const p = normalizePathForMarkers(sourcePath)
    for (const marker of UNTRUSTED_PATH_SEGMENTS) {
      if (p.includes(marker)) return 'untrusted'
    }
  }
  return docId.toLowerCase().startsWith(UNTRUSTED_ID_PREFIX) ? 'untrusted' : 'trusted'
}

/** Trust declared by the source document's own frontmatter (null when absent). */
function trustFromFrontmatter(fm: Record<string, string>): Trust | null {
  const value = fm.trust?.trim().toLowerCase()
  if (value === 'trusted') return 'trusted'
  if (value === 'untrusted') return 'untrusted'
  return null
}

function pickString(fm: Record<string, string>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = fm[key]?.trim()
    if (value !== undefined && value.length > 0) return value
  }
  return undefined
}

/** Read a source file's leading frontmatter block (bounded: 8 KB read). */
function readSourceFrontmatter(path: string): Record<string, string> {
  let fd: number | undefined
  try {
    const st = statSync(path)
    if (!st.isFile() || st.size === 0 || st.size > MAX_SOURCE_BYTES) return {}
    const length = Math.min(MAX_FRONTMATTER_BYTES, st.size)
    const buffer = Buffer.alloc(length)
    fd = openSync(path, 'r')
    const bytesRead = readSync(fd, buffer, 0, length, 0)
    const head = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '')
    return parseFrontmatter(head)
  } catch {
    return {}
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // already closed / never opened — nothing to do
      }
    }
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function asTrust(value: unknown): Trust {
  return typeof value === 'string' && value.trim().toLowerCase() === 'untrusted' ? 'untrusted' : 'trusted'
}

/** Coerce one stored sidecar value into a DocMeta (null when unusable). */
function normalizeEntry(key: string, value: unknown): DocMeta | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const docId = asString(raw.docId) ?? asString(raw.doc_id) ?? (key.length > 0 ? key : undefined)
  if (docId === undefined) return null
  const entry: DocMeta = {
    docId,
    trust: asTrust(raw.trust),
    capturedAt: asString(raw.capturedAt) ?? asString(raw.captured_at) ?? new Date().toISOString(),
  }
  const kind = asString(raw.kind)
  if (kind !== undefined) entry.kind = kind
  const sourceUrl = asString(raw.sourceUrl) ?? asString(raw.source_url) ?? asString(raw.url)
  if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl
  const supersedes = asString(raw.supersedes)
  if (supersedes !== undefined) entry.supersedes = supersedes
  return entry
}

/** Read the sidecar as a docId-keyed object; also accepts a bare list form. */
function readSidecar(packRoot: string): Record<string, unknown> {
  let raw: string
  try {
    raw = readFileSync(sidecarPath(packRoot), 'utf8')
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (Array.isArray(parsed)) {
    const out: Record<string, unknown> = {}
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') continue
      const id = asString((item as Record<string, unknown>).docId) ?? asString((item as Record<string, unknown>).doc_id)
      if (id !== undefined) out[id] = item
    }
    return out
  }
  if (parsed !== null && typeof parsed === 'object') {
    const entries = (parsed as Record<string, unknown>).entries
    if (entries !== null && typeof entries === 'object' && !Array.isArray(entries)) {
      return entries as Record<string, unknown>
    }
    return parsed as Record<string, unknown>
  }
  return {}
}

interface ManifestDoc {
  docId: string
  sourcePath?: string
  generatedAt?: string
}

/** doc_id -> source_path map from manifest.json (the pack's own doc index). */
function readManifestDocs(packRoot: string): ManifestDoc[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(join(packRoot, MANIFEST_FILENAME), 'utf8'))
  } catch {
    return []
  }
  if (parsed === null || typeof parsed !== 'object') return []
  const manifest = parsed as Record<string, unknown>
  const generatedAt = asString(manifest.generated_at)
  const docs = manifest.docs
  if (!Array.isArray(docs)) return []
  const out: ManifestDoc[] = []
  for (const item of docs) {
    if (item === null || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const docId = asString(raw.doc_id) ?? asString(raw.docId)
    if (docId === undefined) continue
    const sourcePath = asString(raw.source_path) ?? asString(raw.sourcePath)
    out.push(sourcePath !== undefined ? { docId, sourcePath, generatedAt } : { docId, generatedAt })
  }
  return out
}

/** Build a DocMeta for a manifest document that has no sidecar entry:
 * frontmatter trust wins, then the path/id heuristic. */
function synthesizeEntry(doc: ManifestDoc): DocMeta {
  const fm = doc.sourcePath !== undefined ? readSourceFrontmatter(doc.sourcePath) : {}
  const trust = trustFromFrontmatter(fm) ?? inferTrust(doc.docId, doc.sourcePath)
  const entry: DocMeta = {
    docId: doc.docId,
    trust,
    capturedAt: pickString(fm, ['captured_at', 'capturedAt']) ?? doc.generatedAt ?? new Date().toISOString(),
  }
  const kind = pickString(fm, ['kind'])
  if (kind !== undefined) entry.kind = kind
  const sourceUrl = pickString(fm, ['source_url', 'sourceUrl', 'url'])
  if (sourceUrl !== undefined) entry.sourceUrl = sourceUrl
  const supersedes = pickString(fm, ['supersedes'])
  if (supersedes !== undefined) entry.supersedes = supersedes
  return entry
}

/**
 * Load the pack's document metadata: the saved sidecar entries plus a
 * synthesized entry for every manifest document that has none.
 *
 * Never throws: a missing/corrupt sidecar or manifest yields {} / partial data,
 * because metadata is advisory — a broken sidecar must not break retrieval.
 */
export function loadMeta(packRoot: string): Record<string, DocMeta> {
  const out: Record<string, DocMeta> = {}
  for (const [key, value] of Object.entries(readSidecar(packRoot))) {
    const entry = normalizeEntry(key, value)
    if (entry !== null) out[entry.docId] = entry
  }
  for (const doc of readManifestDocs(packRoot)) {
    if (out[doc.docId] !== undefined) continue
    out[doc.docId] = synthesizeEntry(doc)
  }
  return out
}

/**
 * Persist doc_meta.json atomically inside the pack root (tmp file + rename in
 * the same directory, so a crash never leaves a half-written sidecar).
 * Entries are normalized and written in docId order for a stable diff.
 */
export function saveMeta(packRoot: string, m: Record<string, DocMeta>): void {
  const entries: Record<string, DocMeta> = {}
  for (const key of Object.keys(m).sort()) {
    const value = m[key]
    const entry = value !== null && typeof value === 'object' ? normalizeEntry(key, value) : null
    if (entry !== null) entries[entry.docId] = entry
  }
  const target = sidecarPath(packRoot)
  mkdirSync(packRoot, { recursive: true })
  const tmp = join(packRoot, '.' + SIDECAR_FILENAME + '.tmp-' + String(process.pid) + '-' + String(Date.now()))
  const payload = JSON.stringify(entries, null, 2) + '\n'
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // tmp was never created or is already gone
    }
    throw error
  }
}

/**
 * Trust for one document id.
 *
 * The sidecar value is authoritative when present (loadMeta already prefers
 * frontmatter-declared trust); an unknown id falls back to the structural
 * heuristic, which needs nothing but the id: a scraped "source-*" snapshot is
 * untrusted, every other document is trusted.
 */
export function trustOf(m: Record<string, DocMeta>, docId: string): Trust {
  const entry = m[docId]
  if (entry === undefined || entry === null) return inferTrust(docId)
  return entry.trust === 'untrusted' ? 'untrusted' : 'trusted'
}
