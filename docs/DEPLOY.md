# dsh-knowledge 部署验证报告（DEPLOY）

> 生成：task-8 / deploy-verify · 时间 2026-12-12 · 机器：Windows / Node 24.15.0 / DSH 0.2.2-rc.5

本文件记录在**隔离 DSH profile** 中安装 dsh-knowledge 并验证工具可见性的结论、证据与后续动作。验证脚本见 `scripts/deploy-check.mjs`。

## 1. 结论速览

| 检查项 | 结果 |
| --- | --- |
| 隔离 profile 创建（`--from-default-profile web --dump-config`） | ✅ 通过 |
| `dsh plugin --profile verify add link:D:/AI/PKE/dsh-knowledge` | ✅ 通过（pnpm 本地 link，无 npm 缓存依赖） |
| `--dump-config` 出现 dsh-knowledge 行 | ✅ 通过（`id: dsh-knowledge` / `name: '@local/dsh-knowledge'`） |
| 启动 web 服务并解析 URL + token | ✅ 通过 |
| token → cookie 认证 | ✅ 通过（GET /?token= 返回 303 + Set-Cookie） |
| 插件运行时激活、三个工具可见 | ❌ **阻塞** |
| `GET /plugins/dsh-knowledge/self-check` | ❌ 404（因插件未激活） |

**总体：安装链路可用，运行时激活被两个问题阻塞，部署尚未 PASS。**

## 2. 环境与前置

- `dsh`：0.2.2-rc.5，入口 `.../runtime/cli/bin/dsh.cmd`（`ELECTRON_RUN_AS_NODE=1` 调 `DeepSeek Harness.exe app.asar/.../cli.js`）。
- Node `v24.15.0`；pnpm `12.11.2`。
- 隔离 `DSH_HOME=D:/AI/PKE/.dsh-verify2`（**未触碰真实 `~/.dsh` 下任何 profile**）。
- 已知环境：npm 缓存目录不可写（EPERM），故用 pnpm 本地 link；pnpm 无法从用户 store 硬链接，自动改用 `D:/AI/PKE/.pnpm-store`。
- git / curl 的 schannel 有问题，本流程不使用它们（HTTP 探测用 Node 内置 `fetch`）。

## 3. 已验证步骤与证据

### 3.1 创建隔离 profile

命令（`DSH_HOME=D:/AI/PKE/.dsh-verify2`）：

```
dsh verify --from-default-profile web --dump-config
```

结果：生成 `.dsh-verify2/profiles/verify/`（`package.json` 的 `dsh.profile.bundles` 初值为 `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）。

### 3.2 本地 link 安装

```
dsh plugin --profile verify add link:D:/AI/PKE/dsh-knowledge
```

结果要点：

```
dependencies:
+ @local/dsh-knowledge 0.1.0 <- ..\..\..\dsh-knowledge
```

且 `@local/dsh-knowledge` 被自动追加进 `dsh.profile.bundles`；`profiles/verify/node_modules/@local/dsh-knowledge` 为指向 `D:/AI/PKE/dsh-knowledge` 的符号链接。

### 3.3 --dump-config 校验

```
dsh verify --dump-config | grep -i dsh-knowledge
```

输出（组合后的 profile 树末尾）：

```
# == @local/dsh-knowledge
- id: dsh-knowledge
  name: '@local/dsh-knowledge'
```

### 3.4 启动并解析 URL / token

```
dsh verify --port 0 --no-open
```

日志要点：

```
dsh: warning: 1 entry did not activate
dsh-knowledge (@local/dsh-knowledge): failed to import: Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]:
  Stripping types is currently unsupported for files under node_modules,
  for "file:///D:/AI/PKE/.dsh-verify2/profiles/verify/node_modules/@local/dsh-knowledge/src/index.ts"
dsh web: http://127.0.0.1:50633/?token=<token>
```

### 3.5 认证 + 自检

- `GET http://127.0.0.1:50633/?token=<token>` → `303`，`Set-Cookie: dsh-<random>=...`（cookie 名带随机后缀，需从响应回读，不能写死）。
- `GET /plugins/dsh-knowledge/self-check`（带上述 cookie）→ **404**。

## 4. 根因分析

### 4.1 [阻塞·部署] node_modules 下的 .ts 无法被 Node 原生类型剥离

包 `package.json` 的 `main` / `exports` 指向 `./src/index.ts`。经 `link:` 安装后，模块解析到的物理路径位于 profile 的 `node_modules/` 下（符号链接路径），Node 24 明确拒绝对 `node_modules` 内文件做类型剥离（`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`）。即使链接目标 `D:/AI/PKE/dsh-knowledge` 在 node_modules 之外，DSH 解析得到的仍是 node_modules 内路径。

**影响**：插件 `import` 直接失败，三个工具不可见，self-check 路由不会注册。

**可行的修复方向**：

1. 构建出 JS 产物（`tsc` 输出到 `lib/`），把 `main` / `exports` 指到 `.js`。这与项目「无构建步骤」的约定冲突，需要产品决策。
2. **不装进 node_modules，改用 `--patch` overlay 以源路径加载**（见 4.2，已实测可绕过本问题）。这是当前代码状态下唯一无需构建的可行路径。
3. DSH 上游支持在 profile 内加载 TS（允许 node_modules 下类型剥离，或内置 loader）。

### 4.2 [阻塞·代码 WIP] registerKnowledgeTools 抛 JsonSchemaError

用源路径 overlay 绕过 4.1 后，插件已能进入 `apply`，但在注册工具时抛错：

```
dsh-knowledge (file:///D:/AI/PKE/dsh-knowledge/src/index.ts):
JsonSchemaError: unsupported JSON schema: schema.properties.text.required is not supported on type "string"
  at ... src/tools.ts:212 registerKnowledgeTools
```

由于 `src/index.ts` 的 `apply()` 先调用 `registerKnowledgeTools()`、之后才注册 self-check 路由，此异常导致路由同样未注册 → 仍 404。

**归属**：`src/tools.ts` / `src/index.ts` 的实现（本任务不改这两个文件）。属于并行开发中的未完成/待修问题，修好后应复测。

### 4.3 [未验证] self-check 路由的 webServer 接口

`src/index.ts` 通过 `ctx.inject(['webServer'], ...)` + `webServer.register({ kind: 'exact', path, handler })` 注册路由。该服务名与注册签名是否正确，需在插件成功激活后确认；否则即使工具注册成功，路由仍可能 404。**目前无法验证**（被 4.2 提前阻断）。

### 4.4 [环境限制] 工具沙箱内 node 无法创建子进程

在 DSH 工具沙箱中运行 node 时，任何 `child_process` 调用都返回 `EPERM`（cmd.exe / node / exe 均失败）。因此 `deploy-check.mjs` 的默认（需拉起 dsh 的）流程在本沙箱内会返回 `ENV_BLOCKED` 并打印手动步骤；完整 live 运行应在**普通终端**执行，或用 `--url` 模式探测已在别处启动的服务。

## 5. scripts/deploy-check.mjs

位置：`scripts/deploy-check.mjs`。仅用 Node 内置模块，ESM，可重复运行（每次从模板重建 profile；pnpm link 幂等；端口用 0 随机；日志落在 `DSH_HOME`；结束时 `taskkill /T /F` 回收进程树）。

用法：

```
node scripts/deploy-check.mjs                      # 默认 link 模式（完整 1-5 步）
node scripts/deploy-check.mjs --mode=overlay       # 源路径 overlay 加载（绕过 node_modules 限制）
node scripts/deploy-check.mjs --url <url>          # 只对已启动服务做认证 + self-check
node scripts/deploy-check.mjs --dsh-home D:/AI/PKE/.dsh-verify2 --profile verify
```

退出码：`0` PASS · `1` FAIL · `2` DEGRADED（插件未激活 / 路由 404）· `3` ENV-BLOCKED（本机无法 spawn dsh）。

自测记录（在本沙箱内）：

- `--url` 指向本地 mock（200 + tools 列表）→ **PASS**（exit 0），证明认证、`Set-Cookie` 回放、工具集校验、分类逻辑均正确。
- `--url` 指向真实 dsh web（本仓库插件）→ **DEGRADED**（exit 2），cookie 认证成功、self-check 404，符合预期。
- 默认 link 模式 → **ENV_BLOCKED**（exit 3），并打印可手动执行的命令清单。

## 6. 推荐部署路径（当前代码状态下）

1. 先让插件可激活：使用 `--mode=overlay`（源路径加载）或补一个 JS 构建产物。
2. 修复 `src/tools.ts` 的 JSON Schema 定义（4.2）。
3. 插件能激活后，确认 self-check 路由的 `webServer` 注册（4.3）。
4. 目标验证：`node scripts/deploy-check.mjs --mode=overlay` 返回 PASS。
5. 若希望 `dsh plugin add link:` 这条标准安装路径也成立，则需为包提供 JS 产物，或推动 DSH 支持 node_modules 下 TS（4.1）。

## 7. 手动复现（可在普通终端 / bash 执行）

```
export DSH_HOME=D:/AI/PKE/.dsh-verify2
dsh verify --from-default-profile web --dump-config
dsh plugin --profile verify add link:D:/AI/PKE/dsh-knowledge
dsh verify --dump-config | grep -i dsh-knowledge
dsh verify --port 0 --no-open      # 从输出取 dsh web: ...?token=...
```

随后用 `node scripts/deploy-check.mjs --url <上一步的完整 URL>` 复跑认证 + 自检。

## 8. 附注（工作区产物）

- 新增 `D:/AI/PKE/.dsh-verify2`（隔离 profile）与 `D:/AI/PKE/.pnpm-store`（pnpm store），均可安全删除。
- 早期手工探测启动的两个 localhost 探针服务（127.0.0.1:54858 / 64573）由后台执行器账户持有，`taskkill` 报 Access denied 未能回收；均为本机回环、无外网暴露，重启即消失，不影响本结论。
