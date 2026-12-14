/**
 * cordis 模块的类型 shim。
 * cordis 是 DSH 宿主的 peer 依赖（本包 dev 环境不可解析），
 * 这里只声明本包用到的最小类型，保证 npm run typecheck 可独立运行；
 * 运行时 import type 会被剥离（构建产物不含 cordis）。
 */
declare module 'cordis' {
  export interface Context {
    tools: {
      register(def: unknown): unknown
    }
    inject?(service: string[], cb: (ctx: unknown) => void): unknown
    get?(name: string): { get?: () => unknown } | undefined
    [key: string]: unknown
  }
}
