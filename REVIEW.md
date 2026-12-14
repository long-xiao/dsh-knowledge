# 交付前总审核清单（v0.1）

> 用途：所有子任务收工后，逐项过一遍。每项必须有**证据**（命令输出/文件/数字），不接受"我觉得没问题"。

## A. 功能正确性
- [ ] A1 `knowledge_recall` 三作用域（project/personal/all）均可用，返回带 `文件:行号` 与 `ref`
- [ ] A2 `knowledge_read` 能按 ref 展开；非法 ref / 不存在的 docId 不抛异常
- [ ] A3 `knowledge_remember` 写入 frontmatter 完整（id/type/trust/createdAt），并触发增量索引
- [ ] A4 supersedes：新条目写入后，旧条目在 recall 中标 `[已被取代]`
- [ ] A5 去重：同内容二次写入被拦；**文件被手工删除后能重新写入**（回归项）
- [ ] A6 增量四态：added/changed/unchanged/removed 统计准确且能收敛（rebuilt 回落 false）

## B. 安全
- [ ] B1 16 类密钥全部脱敏；20 段正常文档 0 误报
- [ ] B2 注入检测覆盖中英文、无行首依赖；写入闸门在缺 `confirmed` 时拒绝
- [ ] B3 untrusted 内容在 recall 输出中被 `<<UNTRUSTED_CONTENT>>` 包裹并带提示
- [ ] B4 审计日志：remember / reject 均留痕，只追加不改写
- [ ] B5 作用域隔离：personal 不进 Git；跨库读取有日志

## C. 性能与规模
- [ ] C1 239 条记忆全量构建 < 1s；增量 < 100ms
- [ ] C2 单次 recall p50 < 150ms（含双路查询 + RRF）
- [ ] C3 输出严格 ≤ max_chars（含截断标记与索引提示）
- [ ] C4 大仓库不扫备份目录：D:/AI/PKE 上 docCount 远小于全仓 1000+

## D. 测试
- [ ] D1 test/security.test.mjs 全绿
- [ ] D2 test/integration.mjs 全绿
- [ ] D3 test/index.test.mjs 全绿（含并发锁、自愈）
- [ ] D4 记忆语料评测 recall@5 记录，弃答率 > 0
- [ ] D5 文档语料（FDE 11 篇）评测记录

## E. 打包与合规
- [ ] E1 package.json：name/version/engines/files 正确，main 指向 src/index.ts
- [ ] E2 cordis.patch.yml 的 id/name 与 package.json 一致
- [ ] E3 LICENSE (Apache-2.0) + NOTICE 修改声明齐全
- [ ] E4 README 中英双语，工具签名与实现一致，未实现功能标注为规划中
- [ ] E5 无新增第三方依赖（除 fflate）

## F. DSH 集成
- [ ] F1 隔离 profile 安装成功，`--dump-config` 出现插件行
- [ ] F2 `/plugins/dsh-knowledge/self-check` 返回 applied:true 与工具名
- [ ] F3 工具在真实会话中对模型可见（需一次真实会话验证）
- [ ] F4 与 prime-memory 共存：降耗配置备好，未自动注入

## G. 文档与决策
- [ ] G1 PLAN.md / RESEARCH.md / eval/BASELINE.md 与实际实现一致
- [ ] G2 decisions/ 至少记录：采用 kb-sieve、放弃自动注入、扫描范围收窄
- [ ] G3 已知限制写清楚（多文档召回、无向量、无视频摄取）

## 审核输出
最终给一份结论：哪些项通过、哪些项带风险、哪些不满足则不能发布。
