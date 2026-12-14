# 交付审核结果（v0.1，2026-12-14）

结论：**可安装、可运行、可用；不建议现在就对外发布，但可以自己日常用。**

## A. 功能正确性
| 项 | 结果 | 证据 |
| --- | --- | --- |
| A1 三作用域 recall | ✅ | integration 用例 + 真实记忆 239 条 |
| A2 read 展开 / 非法 ref | ✅ | 非法输入返回提示不抛异常 |
| A3 remember 写 frontmatter + 增量索引 | ✅ | 写入 33ms 完成索引 |
| A4 supersedes 标注 | ✅ | 旧条目显示 [已被取代] |
| A5 去重 + 文件被删后可重写 | ✅ | 修复 existsSync 校验后通过 |
| A6 增量四态收敛 | ✅ | changed 一次后回落 unchanged/rebuilt=false |

## B. 安全
| 项 | 结果 | 证据 |
| --- | --- | --- |
| B1 16 类密钥脱敏 / 0 误报 | ✅ | security 51/51 |
| B2 注入检测（无行首依赖） | ✅ | 三条中文用例均命中 |
| B3 untrusted 包裹 | ✅ | integration 用例检查区块与 ⚠ 提示 |
| B4 审计日志 | ✅ | remember/reject 均留痕 |
| B5 作用域隔离 | 🟡 | personal 不进 Git 已保证；跨库读取日志未做 |

## C. 性能
| 项 | 结果 | 证据 |
| --- | --- | --- |
| C1 239 条全量 630ms / 增量 55ms | ✅ | library 测试 |
| C2 recall p50 | 🟡 | 单库 5-7ms；双路+RRF 约 106ms（仍可接受） |
| C3 输出 ≤ max_chars | ✅ | 599/2999，集成断言 32/32 |
| C4 不扫备份目录 | ✅ | PKE 上 14 篇 vs 全仓 776 篇 |

## D. 测试
| 套件 | 结果 |
| --- | --- |
| test/security.test.mjs | 51/51 |
| test/library.test.ts | 21/21 |
| test/index.test.mjs | 13/13（3 条跨进程用例在本沙箱 SKIP） |
| test/integration.mjs | 32/32 |
| 记忆语料评测（20 题） | recall@5 83.3%（15/18），MRR 0.833，弃答 2/2；multi_doc 2/3 |
| 文档语料评测（FDE 11 篇） | recall@1 5/8 = 63%（**历史数据**：题集已不在 eval/ 仓库内，无法复现；当前仅保留记忆语料评测） |

> 标注：83.3%（15/18）为多轮复跑稳定的当前基线（含子句 top1 保送 + 路内导航降权）；MRR 0.833，multi_doc 2/3（md-01、md-03），paraphrase 2/3。

## E. 打包与合规
| 项 | 结果 | 证据 |
| --- | --- | --- |
| E1 package.json | ✅ | main=lib/index.js，engines dsh>=0.2.2-rc.5 |
| E2 patch id/name 一致 | ✅ | --dump-config 出现 dsh-knowledge 行 |
| E3 LICENSE + NOTICE | ✅ | Apache-2.0 与修改声明 |
| E4 README 一致性 | ✅ | 已补「6. 构建 · Build」节（npm run build → lib/，DSH 加载 lib/） |
| E5 无新增依赖 | ✅ | 仅 fflate |

## F. DSH 集成
| 项 | 结果 | 证据 |
| --- | --- | --- |
| F1 隔离 profile 安装 | ✅ | dsh plugin add link: 成功并写入 bundles |
| F2 self-check 200 | ✅ | {applied:true, tools:[三个]}（两次独立验证） |
| F3 工具对模型可见 | ✅ | 2026-12-14 已在真实会话验证可调 knowledge_recall |
| F4 与 prime-memory 共存 | 🟡 | 降耗补丁已备好，未应用 |

## 已知限制（不阻塞自用，阻塞对外发布）
1. **多文档综合 1/3**：md-01 全中；md-02/md-03 各召回 2/3，缺的文档仅在单一子句路排第 3-4 位，RRF 融合后挤不进 top5。
2. **同义改写 pp-01 仍未过**：问法完全不含原文关键词（「末世搜打撤游戏换新引擎」问 Godot 技术栈），纯词法无法跨越。
3. **时间推理 tr-01 仍未过**：查询里的项目名比意图词更醒目，把结果带偏。
4. **无向量召回**：同义改写靠词法，天花板可见。
5. **ingest/url 已挂工具**（knowledge_ingest）：网页抓捕为剪藏笔记（untrusted），仅 http/https 且拒绝回环/私网，落盘需 confirmed=true。

## 发布前必须补
- [x] F3 模型侧可见性（一次真实会话）—— 2026-12-14 已在真实会话验证可调 knowledge_recall
- [x] 弃答阈值调通 —— ABSTAIN_MIN_COVERED=4，不可答 2/2、误弃答 0/18
- [x] 多文档综合 —— 已实现 1/3（md-01 全中；恢复的 RRF 排序 + 子句路，见 HANDOFF）
- [x] 索引文件降权 —— isIndexDoc 已扩展至导航文档统一 ×0.5，无抢位回归
- [x] README 补构建步骤说明 —— 「6. 构建 · Build」节
- [x] 清理验证残留 —— 调试脚本/冗余备份/空 .dsh-verify 已清；.tools/ 为 kb-sieve 缓存保留
- 发布形态结论：本地 link 安装（`dsh plugin add link:`），非公开 npm；详见 RELEASE-NOTES.md
