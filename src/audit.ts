/**
 * 追加式审计日志（JSONL）：每次记忆写入/覆盖/拒绝留痕，便于事后追溯。
 *
 * 设计约束：
 * - 只追加，不改写历史行；一行一条 JSON，便于 `tail`/`grep` 手工排查。
 * - 文件固定为 `<root>/.audit.jsonl`，root 不存在时自动创建。
 * - 读取时跳过损坏行（半行写入、手工编辑），不因单行异常丢掉整份日志。
 * 纯本地、无第三方依赖，可在 Node 直接单测。
 *
 * @module dsh-knowledge/audit
 */

import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface AuditEntry {
  ts: string
  action: 'remember' | 'supersede' | 'reject' | 'ingest'
  scope: string
  docId?: string
  title?: string
  hash?: string
  bytes?: number
  reasons?: string[]
}

const AUDIT_FILE = '.audit.jsonl'

/** 审计日志完整路径。 */
export function auditPath(root: string): string {
  return join(root, AUDIT_FILE)
}

/** 追加一条审计记录（自动建目录，只追加不覆盖）。 */
export async function appendAudit(root: string, e: AuditEntry): Promise<void> {
  await mkdir(root, { recursive: true })
  await appendFile(auditPath(root), JSON.stringify(e) + '\n', 'utf8')
}

/**
 * 按时间顺序读出审计记录。
 * limit 为正数时只返回最近 limit 条（尾部切片，顺序仍为旧→新）。
 * 日志不存在返回空数组；损坏行跳过。
 */
export async function readAudit(root: string, limit?: number): Promise<AuditEntry[]> {
  let raw: string
  try {
    raw = await readFile(auditPath(root), 'utf8')
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return []
    throw err
  }
  const entries: AuditEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      entries.push(JSON.parse(trimmed) as AuditEntry)
    } catch {
      // 损坏行（如进程中断留下的半行）跳过，不阻断其余记录
    }
  }
  if (limit !== undefined && Number.isFinite(limit) && limit > 0 && entries.length > limit) {
    return entries.slice(entries.length - limit)
  }
  return entries
}
