/**
 * dsh-knowledge — 本地知识库插件入口。
 *
 * 零常驻（只注册三个工具）、纯本地（SQLite FTS5）、按需检索（不自动注入）。
 * 索引内核复用 dsh-kb-sieve（Apache-2.0，见 NOTICE）。
 * @module dsh-knowledge
 */

import type { Context } from 'cordis'
import { registerKnowledgeTools, type ToolsConfig } from './tools.ts'

export const name = 'dsh-knowledge'
export const inject = ['tools']

export interface Config extends ToolsConfig {}

export function apply(ctx: Context, config: Config = {}): void {
  registerKnowledgeTools(ctx, config)
  // 自检路由：安装后可直接 curl 验证插件已生效（不暴露任何内容，只报状态）。
  try {
    const anyCtx = ctx as unknown as { inject?: (s: string[], f: (c: unknown) => void) => void }
    if (typeof anyCtx.inject === 'function') {
      anyCtx.inject(['webServer'], (webCtx) => {
        const w = webCtx as { effect: (f: () => unknown) => void; webServer: { register: (r: unknown) => unknown } }
        w.effect(() => w.webServer.register({
          kind: 'exact',
          path: '/plugins/dsh-knowledge/self-check',
          handler: (_req: unknown, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b: string) => void }) => {
            res.statusCode = 200
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.end(JSON.stringify({ plugin: name, applied: true, tools: ['knowledge_recall', 'knowledge_read', 'knowledge_remember'] }, null, 2))
          },
        }))
      })
    }
  } catch {
    // 路由注册失败不影响工具本身
  }
}
