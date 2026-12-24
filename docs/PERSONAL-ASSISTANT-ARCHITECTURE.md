# 个人助理（DSH 个人助理体系）核心架构

> 面向外部 AI 读者的架构说明。整理时间：2026-12-24（Asia/Shanghai）。
> 范围：运行在 DeepSeek Harness（DSH）桌面版上的「个人助理」整体：宿主、profile、插件、预设、记忆/知识库、自动化任务、备份与治理。

---

## 1. 一句话

一台 Windows 主机上，以 **DSH 桌面版（0.3.0-rc.4）** 为宿主、**`desktop` profile** 为装配中心，
通过 34 个 bundle 插件拼出「**本地持久化记忆/知识库 + 定时自动任务 + 多端接入 + 治理约束**」四层能力；
工作区在 `D:\AI\deepseek\个人助理`，个人数据在 `C:\Users\Administrator\.dsh`（个人记忆与知识库均为 Markdown 真源 + SQLite FTS5 派生索引）。

---

## 2. 分层总览

```text
┌─────────────────────────────────────────────────────────────────────┐
│  用户界面层         DSH 桌面端 Web GUI (127.0.0.1:<port>) · 对话/会话  │
├─────────────────────────────────────────────────────────────────────┤
│  Agent 运行层       preset: ptc（主会话，全工具）· auto（只读受限预设） │
│                     子代理 subagent/fork · 后台 jobs · 计划/压缩       │
├─────────────────────────────────────────────────────────────────────┤
│  能力插件层  (profile: desktop → cordis.patch.yml + package.json)     │
│   · 工具：fs/fs-search/bash/pwsh · web(search/fetch) · email ·        │
│           knowledge(dsh-knowledge) · schedule · windows-mcp · 文档   │
│   · 系统：approval-gate(审批) · auto-review · timeline · auto-preset │
│   · 其他：context / memory 插件 / 插件市场 / 子代理(codex,claude)     │
├─────────────────────────────────────────────────────────────────────┤
│  持久化层    ~/.dsh                                          │
│   · memory/memories/**  个人记忆 239 条 · trellis/memory/** 知识库 23+ │
│   · storages/schedule.json 定时任务 · schedules/日志                  │
│   · profiles/desktop      profile 与插件依赖清单                       │
│   · AGENTS.md            全局指令（含知识库闭环规则）                   │
│   · memory_export/       记忆导出脚本+latest+snapshots（工作区）       │
│   · backups/             dsh-backup-*.zip（工作区，不含凭据）          │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 3. 各层职责与关键路径

### 3.1 宿主与 profile

- **DSH 桌面版**：`D:\AI\deepseek\resources\app.asar\dsh\`（Electron 打包，`@deepseek-ai/dsh` 0.3.0-rc.4）。
- **profile**：`C:\Users\Administrator\.dsh\profiles\desktop\`
  - `package.json` → `dsh.profile.bundles` 共 **34 个** 启用 bundle；`cordis.patch.yml`（860+ 行）是各插件行的配置覆盖层。
- 宿主注入的关键服务：tools 注册表、agents、schedule、session、storage；当前权限策略为 `danger-full-access` + 审批 `never`（仅当前会话），另装 `dsh-approval-gate`。

### 3.2 预设（Agent preset）

| preset id | 来源 | 用途 | 工具面 |
|---|---|---|---|
| `ptc` | 内置（`dsh-web-app/presets/ptc.patch.yml`） | 主会话默认 | 全量：pwsh/bash、fs + fs-search、jobs、schedule、skills、subagent、workflow(ptc)、web、plugin-manager、文档、MCP |
| `standard` / `chat` / `minimal` / `cordis` | 内置 | 可选 | 各有裁剪 |
| `auto`（**自建**） | `@local/dsh-auto-preset`（`D:\AI\deepseek\个人助理\auto-preset\`） | 只读自动任务 | 仅 `tool-fs(read)`、`tool-fs-search`、`dsh-knowledge`、`tool-web(search+fetch)`、压缩；**无 shell、无写入、无 subagent、无 plugin_manager、无 schedule** |

- `auto` preset 已安装并激活（插件列表 `preset-auto` active），但在 `D:\AI\deepseek\个人助理\auto-preset\cordis.patch.yml` 中注册，profile 包名 `@local/dsh-auto-preset`。
- 已知限制：DSH 的 `schedule_create/schedule_edit` 只能把任务绑到**当前会话的 preset**，无法在工具层指定；因此 4 个自动任务仍以 `ptc` 运行，改用 **prompt 前置【工具限制】** 做软约束，待宿主支持后再切 `auto`。

### 3.3 记忆与知识库（核心数据层）

**两套存储：**

| 存储 | 位置 | 格式 | 数量（2026-12-23） |
|---|---|---|---|
| 个人记忆（dsh-prime-memory） | `~/.dsh\memory\memories\**\*.md` | frontmatter: name/type/priority/createdAt/updatedAt/id/hash | 239 条 |
| 知识库（dsh-knowledge，`@local/dsh-knowledge`） | `~/.dsh\trellis\memory\**\*.md` | frontmatter: id/type/title/category/status/tags/createdAt | 23 条+（`packs/personal/kb.sqlite` 索引） |

- **dsh-knowledge 插件**：本地优先、零常驻、不自动注入；Markdown 为真源，SQLite FTS5（`node:sqlite`）为可重建派生索引。
  四个工具：`knowledge_recall / knowledge_read / knowledge_remember / knowledge_ingest`（网页剪藏，untrusted 包裹与注入检测）。
- **写入闭环规则**（`~/.dsh\AGENTS.md` 的「知识库闭环（任务结束前）」）：任务结束前产生可复用结论必须 `knowledge_remember` 写回（scope personal/project，kind decision/spec/research/pitfall/note，同名旧条目用 supersedes 取代，临时过程不写）。
- **查询规则**：回答进度/决策/偏好前先 `knowledge_recall`；架构问题先查架构条目再读源码。
- **分类目录**：`work/backlog/`（待开发清单与进展）、`research/proactive/`、`distill/rules/`、`problems/{computer,tools}/`、`sources/web/`。
- **蒸馏机制**：把 `memory/tool_experience`（12）与 `memory/common_pitfalls_experience`（17）合并蒸馏为 2 条跨项目规则（`distill/rules/`）。
- **记忆导出**（`memory_export/export_memory.py`）：读两套存储 → 输出 `latest/memories.jsonl`（每行 store/id/title/type/…/content/hash）+ `latest/markdown/<store>/<type>/<safe_title>-<hash8>.md` + `latest/manifest.json`（counts + hash_signature）；`snapshots/YYYY-MM-DD/` 内容未变则跳过（`--full` 强制）。首次导出 260 条、0 重复。

### 3.4 自动化任务（schedule）

存储：`~/.dsh\storages\schedule.json`（tasks 表，record + target + status + deliveryHistory）。
5 个 **active** 定时任务：

| 标题 | 时间（Asia/Shanghai） | target | 备注 |
|---|---|---|---|
| 同步 QQ 与 Gmail 邮件到记忆星图 | 每天 08:45 / 12:45 / 18:45 | 既有 session | 用 dsh-email 只读两邮箱，增量归档到 `D:/AI/大肥鱼记忆星图`；严格禁发信 |
| 每日记忆整理（Deep Dream 式） | 每天 23:30 | new_once | 读当日新记忆/知识 → `knowledge_remember` 蒸馏；禁改原文件/配置；prompt 前置【工具限制】 |
| 每日简报 + 待办巡检 | 每天 08:30 | new_once | 只读 recall/backlog；首行 `[BRIEFING] YYYY-MM-DD 简报`，待开发/关注待办/昨天变化 |
| 插件兼容检查 | 每天 10:00 | new_once（cwd=工作区\常用工具） | 只读对照 DSH 版本检查插件；不自动升级 |
| 每周 DSH 备份 + 记忆导出 | 每周日 21:00 | new_once | 跑 `backup_dsh.py --keep 8` 与 `export_memory.py` |

- 任务由 `ctx.schedule` 宿主服务驱动；`schedule_create/edit` 是模型可调用的工具；任务 id 形如 `schedule-{uuid}`。
- **工具限制策略**：① 自建只读 `auto` preset（装而未绑）；② 受限于宿主能力，当前以 prompt 前置【工具限制】声明允许/禁止工具（记忆整理/简报/插件检查）。

### 3.5 备份与风险控制

- **`backup_dsh.py`**（工作区根）：zip 打包 `.dsh` 的 `memory/`、`trellis/`、`profiles/desktop/{package.json,cordis.patch.yml,cordis.yml}`、`storages/schedule.json`、`AGENTS.md` → `backups/dsh-backup-YYYYMMDD-HHMMSS.zip`；`--keep N` 保留最近 N 份；`latest.json` 摘要。
  - **凭据不进入备份包**（`.credentials.yaml`、`.env` 已从 TARGETS 移除）；首份含凭据的旧 zip 已删除。
- **`.gitignore`**（工作区）：忽略 `backups/`、`memory_export/snapshots/`、`memory_export/latest/`。
- **依赖瘦身**：已移除未启用的 `dsh-engramory`（依赖面 19→18 个运行时依赖 / 34 bundles）。
- 已知风险：`auto` preset 未绑定到任务（软约束而非硬隔离）；恢复演练未做；公开仓库无截图。

### 3.6 多端接入与公开化

- **dsh-email 1.1.1**：已启用（bundle `dsh-email`）；账号「邮箱管理」（QQ，imap.qq.com/smtp.qq.com）与「google邮箱」（Gmail，imap.gmail.com/smtp.gmail.com），`email_health` 配置正常，且已实测 QQ/Gmail `email_folders`/`email_list` 真实连通（INBOX 未读分别 943 / 1009）。发送需审批闸门（`sendApproval: true`），当前任务禁止外发。
- **公开仓库**：`https://github.com/long-xiao/dsh-knowledge`（**PUBLIC**），Apache-2.0，基于 dsh-kb-sieve 修改；topics: deepseek-harness, plugin, knowledge-base, sqlite-fts5, markdown；release v0.1.0–v0.3.1；README 中英双语 + badges + 快速上手 + 架构图；最近提交 `274697d`。
  - **未推送**：个人助理工作区不是 git 仓库，`backup_dsh.py`、`memory_export/`、`auto-preset/`、调研报告、`.dsh` 配置与记忆均仅在本机（按用户要求暂不推送）。

### 3.7 治理与运行纪律

- **AGENTS.md**（`~/.dsh\AGENTS.md`，改前有备份 `.bak-before-kb-closure-20261223`）：知识库查询/写入规则、沙盒主目录提示（不要依赖 os.homedir() 推断 `.dsh`，以 knowledge_recall 返回 src 为准）、知识库闭环。
- 修改既有文件前先备份；不向微信/QQ/邮件等外部通道发送内容（除用户明确授权的邮件归档任务的只读操作）。
- 历史决策与坑记录于知识库 `work/backlog/`、`distill/rules/`。

---

## 4. 数据流（一次对话到落盘）

```text
用户消息 → DSH Web GUI → preset(ptc) 的 Agent loop
   ├─ 调工具：knowledge_recall（先查库） → dsh-knowledge → SQLite FTS5 → 命中 Markdown 原文
   ├─ 调工具：read/glob/grep/fs-search → 本地文件系统（workspace）
   ├─ 调工具：web_search/web_fetch（dsh-free-search：ddg + fs-quality-fetch）
   ├─ 调工具：email_*（dsh-email，只读为主；发信走审批）
   └─ 结论 → knowledge_remember（写 ~/.dsh/trellis/memory + 增量索引 + 审计）
定时任务（ctx.schedule）→ new_once 会话（独立）→ prompt 驱动的只读巡检/蒸馏 → 结论写知识库
每周日 21:00 → backup_dsh.py + export_memory.py → backups/*.zip + memory_export/latest + snapshots
```

---

## 5. 关键文件索引

| 路径 | 内容 |
|---|---|
| `C:\Users\Administrator\.dsh\AGENTS.md` | 全局规则（知识库、沙盒提示、知识库闭环） |
| `…\profiles\desktop\package.json` | bundle/deps 清单（34 bundles） |
| `…\profiles\desktop\cordis.patch.yml` | 插件配置覆盖层（web 搜索指向 dsh-free-search；tool-email 账号配置等） |
| `…\storages\schedule.json` | 定时任务持久化 |
| `…\memory\memories\**` / `…\trellis\memory\**` | 个人记忆 / 知识库真源 |
| `D:\AI\deepseek\个人助理\auto-preset\` | 自建受限 preset 包 |
| `D:\AI\deepseek\个人助理\backup_dsh.py` | 备份脚本 |
| `D:\AI\deepseek\个人助理\memory_export\export_memory.py` | 记忆导出脚本 |
| `D:\AI\PKE\dsh-knowledge\` | dsh-knowledge 插件源码（公开仓库工作副本） |
| `D:\AI\大肥鱼记忆星图\` | 邮件归档目标库（NewsPocket/普通邮件 Markdown） |

---

## 6. 已知限制 / 后续可做

1. `auto` 只读 preset 未真正绑定到定时任务（宿主限制：schedule 工具无 preset 参数）；当前靠 prompt 约束。
2. README 缺真实截图/演示动图；备份恢复演练未做；知识库条目持续增长缺去重/淘汰策略（建议每月记忆审计）。
3. 每日简报与每日记忆整理的首次运行输出尚未实测（分别 08:30 / 23:30 首跑）。
4. 邮件同步任务历史 session 绑定（target.kind=session）；dsh-email 刚启用，后续跑一轮需确认归档状态文件推进正确。
5. 个人助理工作区未纳入版本控制（仅本机 + 每周 zip 备份）。

---

*本文档由个人助理会话整理，描述的是运行中系统的事实快照；代码与配置为准，若文档与实现冲突，以仓库中源码与 `cordis.patch.yml` 为准。*
