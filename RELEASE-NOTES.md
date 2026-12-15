# 发布准备评估（2026-12-14）

> 本文件是「发布准备」任务的交付记录，回答了：这个插件应该怎么对外发布？发布前已具备什么？

## 一、发布形态结论：本地 link 安装（私人/团队内部分发）

推荐形态是 **`dsh plugin --profile <p> add link:<仓库路径>`**（本地 link），
不需要发布到公开 npm。原因：

1. **依赖隔离**：peerDeps（`@deepseek-ai/dsh-tools`、`cordis`）由 dsh 宿主提供，
   公开 npm 需要精确的 peer 版本同步，维护成本高。
2. **数据本地化**：插件与用户的 `~/.dsh`、`.trellis/` 强绑定，公开分发价值有限。
3. **审计友好**：本地 link 保持源码可读、可 diff、可回滚。

| 分发渠道 | 方式 | 适用 |
|---|---|---|
| 本地 link（推荐） | `dsh plugin --profile desktop add link:D:/AI/PKE/dsh-knowledge` | 个人 / 团队内部 |
| Git 仓库 + add 路径 | 推到 GitHub 后 `dsh plugin add <git-url>` | 需要版本管理 / 协作 |
| npm 公开包 | 去 `private:true`、补 `repository`、`npm publish` | 不推荐（见上） |

## 二、发布前就绪度检查（对应 REVIEW-RESULT 发布前必须补）

| 项 | 状态 | 说明 |
|---|---|---|
| F3 模型侧可见性 | ✅ | 真实会话可调 `knowledge_recall`（本环境已多次验证） |
| 弃答阈值调通 | ✅ | `ABSTAIN_MIN_COVERED=4`，不可答 2/2、误弃答 0/18 |
| README 补构建步骤 | ✅ | 「6. 构建 · Build」节（`npm run build`→`lib/`） |
| 清理验证残留 | ✅ | 调试脚本已清、冗余 backup-trellis 已清、空 .dsh-verify5/6 已删 |
| package.json 元数据 | ✅ | keywords/author/sideEffects 已补，JSON 校验通过 |
| LICENSE + NOTICE | ✅ | Apache-2.0，kb-sieve 归属声明完整 |
| 构建产物自包含 | ✅ | `lib/` 无仓库内路径依赖，可跨 Node ≥22 运行 |

## 三、若要走 GitHub 分发（可选下一步）

1. 在 `D:/AI/PKE` 大仓内独立初始化 `dsh-knowledge` 仓库（当前无独立 git），
   或推送整个 PKE 子目录到新 GitHub 仓库。
2. package.json 补 `repository`、`homepage`、`bugs` 字段。
3. 打 tag（如 `v0.1.0`）+ GitHub Release 说明（引用 README + REVIEW）。
4. 若公开，确认 NOTICE 中 kb-sieve 修改声明与 Apache-2.0 合规。

## 四、下一步建议

- 当前版本 **0.1.0** 适合私人日常使用；对外分发前建议：
  - 跑一次完整回归（已绿：integration 32/32、security 51/51、eval recall@5 83.3% MRR 0.833）；
  - 决定是否去掉 `private:true`；
  - 若公开发布，检查 engines.dsh 兼容矩阵（见 README §7）。


---

## 五、版本演进与当前状态（更新至 v0.3.1，2026-12-15）

本文件写于 v0.1.0 时期，记录的**发布形态结论仍然有效**（本地 link + GitHub，不发布公开 npm；
详见上方各节），此后版本均在 GitHub 发布，形态未变。

| 版本 | 主题 | 关键变化 |
| --- | --- | --- |
| v0.1.0 | 首发 | 三个工具（recall/read/remember）、FTS5 索引、安全层；recall@5 72.2% |
| v0.2.0 | 网页剪藏 | 新增第四工具 `knowledge_ingest`（SSRF 防护 + confirmed 闸门 + 正文哈希去重） |
| v0.3.0 | 检索质量 | 子句路区分度加权 + 末位子句深保送；recall@5 88.9% → **94.4%**，multi_doc 3/3 |
| v0.3.1 | 归档与鲁棒性 | 中文元文档 `NAV_META` 降权；归档 tr-01 不可行性分析 + 镜像堆积/自污染两条教训 |

**当前状态（2026-12-15 实测）**：recall@5 **17/18 = 94.4%**、MRR 0.833；
回归 security 51/51、library 21/21、index 16/16、integration 32/32 全绿；
唯一未解为 tr-01（时间推理，词法天花板，详见 `eval/BASELINE.md` 第八轮）。

发布命令（与 v0.1.0 一致）：
```bash
dsh plugin --profile <profile> add https://github.com/long-xiao/dsh-knowledge
git tag -a vX.Y.Z -m "..." && git push origin main vX.Y.Z
gh release create vX.Y.Z --title "..." --notes-file <文件>
```
