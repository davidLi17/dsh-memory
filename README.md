# dsh-memory

![npm](https://img.shields.io/npm/v/@fooxe/dsh-memory) ![license](https://img.shields.io/badge/license-MIT-blue) ![node](https://img.shields.io/badge/node-%3E%3D22.19-green)

**English** | [**中文版**](#中文版)


## davidLi17 自用版 / Personal fork

基于 [annkun/dsh-memory](https://github.com/annkun/dsh-memory)，保留 MIT 许可证与上游归属。当前自用版：`26.11.24-lhg`。

安装或切换到此版本（DSH Desktop）：

```sh
dsh plugin --profile desktop add 'github:davidLi17/dsh-memory#main'
```

安装后重启 DSH Desktop，只保留一份此插件。此分支随源码提交 `lib` 和客户端构建产物，安装无需运行 `prepare` 脚本。

- **用户偏好**：`scope: user, kind: memory`，跨项目通用。
- **项目决定**：`scope: project, kind: memory`，只供当前工作区使用。明确要求项目记忆但没有项目目录时返回错误，不改存用户记忆。
- **历史资料**：`kind: reference`，仍选择所属的 user/project；保存在同一作用域内的 Markdown 文件中，以 `kind` 字段区分。不会写入常驻 `MEMORY.md` 索引，可通过 search/read/list 按需找到。适合历史会话 ID、日志字段、还原步骤和长教程；不会自动生成 Skill。

设置 → Memory → 编辑，可修改用途以及所属用户/项目。迁移先保存目标及索引再清理来源，目标存在同 ID 或同标题时拒绝覆盖。尚未登记的项目需先在 DSH 创建工作区。旧文件没有 `kind` 时仍按长期记忆读取，现有记忆不会自动迁移或重新分类。

`memory_save` 建议明确选择 scope 和 kind；旧调用省略 scope 时保持原有自动选择，省略 kind 时保留已有用途，新条目默认 memory。模型不再从已知会话的项目旁路检索宿主启动目录的项目记忆。

This fork separates purpose (`memory` / `reference`) from scope (`user` / `project`). References remain searchable without standing prompt injection. Existing files keep their behavior. The settings editor can reclassify or move entries to a known workspace without overwriting destination entries. No automatic migration, classifier service, or extra runtime dependency is introduced.

### DSH 0.3.0-rc.2 兼容验证（26.12.15-lhg）

新增精确的 `0.3.0-rc.2` 预发布 peer 声明，保留既有支持范围。通过官方 npm 版的 Linux Web 安装，并使用真实会话验证切换目录后仍能找回已触达的目录记忆，且不影响另一会话。没有修改记忆行为、权限或依赖版本；macOS / Windows 桌面未验证。

### DSH 0.3.0-rc.1 目录记忆修复（26.12.14-lhg）

在 0.3.0-rc.1 上直接读取宿主 SessionData 的目录版本；进入子目录、读过文件再回到原目录后，仍能找到已触达的目录记忆，其他会话不会收到该记忆。无法确认目录语义时，不猜测相对路径。旧版宿主继续走原路径。已验证 Linux Web 上的安装与设置接口，以及官方 0.3.0-rc.1 会话组件的目录回放；不是 macOS / Windows 桌面端兼容声明。

### DSH 0.2.3-alpha.2 目录切换适配（26.11.24-lhg）

仅调整目录触达的重放：新版跟随宿主提交的工作区目录变更，不把退役的旧目录事件算作新版的目录移动；旧版继续使用原有事件。保留项目与用户记忆、参考条目及其他会话的隔离规则。版本验证范围为官方 rc.5 与 alpha.2；未改设置面板或其权限。

### DSH 0.2.2-rc.2 源码宿主验证（26.11.12-lhg）

- 新增精确 `0.2.2-rc.2` peer 支持，保留旧版范围；开发依赖仍固定 rc.1。检查时 npm 尚未发布 rc.2 的核心包，因此不能将源码宿主验证写成 npm 发布版安装验证，也不使用尚不存在的包破坏已有 CI。
- 官方源码固定 [`dsh-v0.2.2-rc.2` / `ddac9676`](https://github.com/deepseek-ai/deepseek-harness/tree/ddac96760b6edf8fa0fe17cbdcf0b512f4c12b2c)。projection 注册与 reader 契约未变；Session 新增批次追加，working-directory 新增 access 协调与结构化错误，已提交的目录事件保持兼容。记忆业务逻辑、缓存版本、隔离、reference 按需读取、备份与严格 JSON 均不变。
- `npm run test:source-host -- /path/to/built/official/host` 使用已构建且 tracked 源码未修改的官方 checkout，在临时目录接入真实 rc.2 依赖图，验证全部测试、批次目录切换/触碰/隔离/无效批次原子拒绝，再打包独立安装并核对产物与真实 projection。应使用与官方构建一致的 Node；该命令不修改宿主 checkout、不升级用户安装。
- 原三版 `npm run test:compat` 与 `npm run test:package` 继续验证 npm 已发布宿主。源码 gate 验证本插件需要的宿主组件，不代表官方整个 workspace 的构建或 Desktop UI 已通过。

This release adds an exact rc.2 peer declaration and reproducible tests against the official source-built host. Published development dependencies stay on rc.1 until rc.2 packages are available. It changes no memory behavior, permissions, workflow, or installed profile.

### DSH 0.2.2-rc.1 兼容更新（26.11.10-lhg）

- 明确声明 `0.2.2-rc.1` 与 `0.2.1-rc.5` 的预发布 peer 支持；开发依赖固定在 `0.2.2-rc.1`。保留旧宿主范围，不新增运行时依赖或扩展权限。
- 等待异步 projection 注册完成后再发布记忆提示词，使用返回的专属 reader；同时兼容旧同步 disposer / snapshot 读取。注册或读取失败只退回当前目录规则，不误读其他注册者的状态。
- 按真实 Session 的 `event.data` 与 JSON 字符串参数记录触碰；目录回放使用已提交的 `working-directory/change`，失败的 `working_directory` 请求不会让后续触碰串到错误目录。仍接受旧平铺事件。
- projection 缓存版本升至 3，从会话事件重建触碰状态；不迁移或覆盖记忆文件。项目隔离、reference 按需读取、整理备份、全局管理页和 PTC 无损 JSON 输出规则不变。

核对的官方源码为 [`dsh-v0.2.2-rc.1` / `66491b05`](https://github.com/deepseek-ai/deepseek-harness/tree/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db)。对应契约：
[异步注册迁移](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/docs/upgrade-guide/v0.2.1-rc.2/session-projection-handles/guide.md)、
[真实会话事件](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/core/session/src/types.ts)、
[提交后的工作目录](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/session/working-directory/src/index.ts)。

`npm run test:compat` 在系统临时目录安装各版独立依赖图，逐版编译并运行全部测试，防止旧版借用开发目录的新宿主。测试覆盖真实 Cordis/Session/projection/native executor，以及同步旧接口、异步拒绝、卸载、恢复和不同会话隔离。原始 `0.0.1-rc.1` 的未发布 type-only peer 继续沿用已有 `--legacy-peer-deps` 安装方式。`npm run test:package` 另行验证构建产物打包、独立安装、文件一致性和真实宿主激活。验证结果不等同于用户电脑上的 Desktop UI 实测；安装后仍需重启 DSH Desktop。

### 可视化管理 / Visual manager（0.13.11-lhg.3）

- 支持的宿主可从侧栏 **Memory** 打开独立管理页；**设置 → Memory** 始终保留，两个入口共用同一面板。没有独立页面插槽的旧宿主仍使用设置入口。
- 顶部总览区分长期记忆、历史资料和项目范围；左侧范围导航，中间按用途筛选与搜索，右侧按需读取详情。搜索只匹配列表中的标题、摘要、标签和路径，不会提前读取全部正文。
- 新增、编辑、移动、用途切换沿用现有五个 HTTP 接口与文件存储。失败保留草稿；面板内切换前提示未保存修改；切换宿主页面后在同一入口恢复本浏览器会话内的草稿（不跨刷新/重启）；删除必须确认，且 **没有撤销或自动恢复**。
- 嵌套但未登记的范围只显示摘要，不放宽文件访问权限。手工文件标题超过 60、正文超过 20000 字符时保留完整显示并提示外部编辑，不静默截断。
- 窄屏和设置页采用列表/详情切换；支持键盘操作及宿主深浅主题。`serviceAnchor` 只标为“服务启动目录”，不是当前会话工作区。
- `stats.entries` 是索引行数，`indexBytes` 是索引字节，`memoryFiles` 包含历史资料；这些统计不表示本会话注入量、访问次数或 token 消耗。当前接口无 revision/ETag，保存不提供跨窗口冲突合并，请先刷新核对外部修改。

此版本仅升级管理界面，不新增整理记忆入口或 `/dream` 功能，不改变已有技能、五个模型工具、作用域隔离和 reference 不常驻规则；没有后台 AI、图谱、新数据库或数据迁移。

### 按需整理 / On-demand consolidation

对 DSH 说：“加载 memory-organize 技能，整理我的用户与当前项目记忆，合并重复，历史资料改为按需检索，保留来源。”

插件随包挂载一个独立的官方 filesystem skill provider，只发现本包的技能，不重复扫描默认目录。宿主须已有 `@deepseek-ai/dsh-skill-filesystem`；此包将它声明为 optional peer，不安装另一套 DSH 运行时。

Agent 会通过现有 list/search/read/save 和新增 `memory_update` 执行整理；更新工具参数为 id、原 scope，可选 targetScope、kind、title、content，project 只指当前会话工作区。合并先保存新短结论，再把来源条目改为 reference，保留原 id 和出处。归属不明先保留，不猜测迁移。

更新、迁移以及超过原有 500 条文件上限而淘汰前，将原文保存到原作用域 `backups/<id>/`，这些备份不参与检索与提示词注入。需要还原时可用返回的 backup_file 核对原 scope/kind/content 再通过编辑恢复。没有后台调度、额外 LLM 请求或自动生成多份 summary；既有 MEMORY.md 继续负责短索引。安装本插件不会立即改动任何现有记忆。

The bundled skill consolidates through the current agent, with source-preserving reference entries and pre-update backups. It is loaded on demand; there is no background model or scheduler.

Development: `npm ci --legacy-peer-deps --ignore-scripts` (upstream declares an unpublished transitive peer), then `npm run build` and `npm test`.

## English

**Persistent memory for DeepSeek Harness — the Claude Code memory model: your agents remember across sessions, wake up with context, and never mix projects. Pure files, zero dependencies.**

## What it does

> Your DSH agent meets you for the "first time" — **every single session**.
> With dsh-memory, it remembers.

```text
Session 1   You: "Remember — this project uses pnpm, not npm."
            Agent: saved via memory_save

Session 2   You: "Which package manager do we use?"
            Agent: "pnpm — you told me yesterday."   <- no re-asking, ever
```

No server, no account, no embedding provider. Just plain markdown files — delete the directory and that scope forgets everything.

## Highlights

### 🖥️ A visual memory manager, not a markdown dump

**Settings → Memory** opens a full manager: every memory from both scopes in one searchable list, workspaces as an expandable tree (nested sub-project scopes discovered automatically), sub-folder grouping, and live guard gauges (index lines / KB / file count). Add, rewrite, tag, or delete any memory **right in the panel** — through the exact same guarded pipeline as the agent's own tool calls, so what you fix in the UI is precisely what the model sees next session.

### 👆 Touch activation — CLAUDE.md semantics (v0.13)

Project memories carry sub-directory tags. A tag injects when the session's working directory sits inside it — **or the moment the session touches it**: one `read`/`edit`/`write`/`grep`/`glob`/`bash`/`pwsh` call into `frontend/src` activates `[frontend]` and `[frontend/src]` for the rest of the session. Activation is monotone and survives session resume — exactly like nested CLAUDE.md files, triggered by what you actually do, not just where you `cd`'d at launch.

Untouched areas are hinted, never silently hidden: `+3 more tagged to areas you haven't touched — memory_search surfaces them.`

### 🧠 Session-scoped — reads and writes agree

Each session's prompt carries ITS workspace's memories, and `memory_save` lands in that same workspace. Multi-session web hosts get zero cross-workspace bleed.

### 📉 Bounded by design

Root-level memories always inject; area memories load on work/touch; a 25-entry injection cap plus hard limits — 200 lines / 25 KB index, 500 memories per scope — keep the prompt flat no matter how much you remember.

### 🔒 Safety in the plumbing

Atomic writes (a crash never leaves half a file) · secrets refused on **every** write path, panel included · cross-origin + method gate on the panel API · traversal-proof ids · `$HOME`, drive roots and tmp dirs can never become a project scope (Windows-aware guards).

### 🪶 Zero dependencies

Nothing to provision, nothing to break. Lean hosts degrade gracefully — every optional host service is read defensively, tools keep working without them.

## Quick start

**Prerequisite**: the DSH CLI — `npm install -g @deepseek-ai/dsh`. From a source checkout, prefix commands with `pnpm`.

**1 · Install (one command)**

```sh
dsh plugin --profile web add @fooxe/dsh-memory        # DSH CLI installed
pnpm dsh plugin --profile web add @fooxe/dsh-memory   # from a source checkout
```

`--profile` is **required** and goes **before** `add` — pick the profile you actually boot (`web` for the Web UI; see `~/.dsh/profiles/`). Manual `npm i -g @fooxe/dsh-memory` + `dsh web --patch ./overlay/dsh-memory.cordis.yml` also works, but `plugin add` is the recommended path.

**2 · Restart DSH — the step everyone misses**

Tools register **only at service startup**. Stop the service (Ctrl+C), start it again, then open a **new** chat.

**3 · Verify (30 seconds)**

Say *"Remember that I prefer pnpm over npm."* → a `memory_save` call appears. Open a **new** session and ask *"Which package manager do I prefer?"* → answered from the injected index. `~/.dsh/memory/MEMORY.md` now exists; inside a project, decisions land in `<project-root>/.dsh/memory/` — commit it and the whole team shares it.

### Troubleshooting (every row battle-tested on a real install)

| Symptom | Fix |
|---|---|
| `dsh: command not found` | Install the DSH CLI first — see Prerequisite |
| `required option '--profile <name>'` | It goes **before** the subcommand: `dsh plugin --profile web add ...` |
| pnpm `ERR_P..._STORE: Unexpected store location` | Your terminal pnpm differs from DSH's bundled one (11.7.0). Delete the profile dir (`~/.dsh/profiles/web`) and re-run `plugin add` — it rebuilds cleanly |
| Installed + restarted, still no memory tools | Check startup logs for `warning: ... did not activate`, and `dsh --profile web --dump-config \| grep fooxe` to confirm the tree entry; file an issue with the log if it persists |
| `ERR_PNPM_IGNORED_BUILDS` after install | Harmless here (zero native deps); `pnpm approve-builds` in the profile dir clears it |
| `plugin add` installs an **old version** | Your default registry (a mirror) lags behind npmjs. Pin explicitly: `npx pnpm@11.7.0 add @fooxe/dsh-memory@latest --registry=https://registry.npmjs.org`, or add `@fooxe:registry=https://registry.npmjs.org` to `~/.npmrc` |

## Tools

| Tool | Purpose |
|---|---|
| `memory_save` | Save a durable memory; scope defaults to project inside a detected project root, user elsewhere |
| `memory_search` | Case-insensitive keyword search across both scopes (ids, titles, tags, content) |
| `memory_read` | Read one full memory — Claude Code's `project_memory_read` field contract (`content?`, `local_file?`, `size_bytes`, `updated_at`, `truncated`) |
| `memory_list` | Recent memories per scope, newest first |

Tool descriptions embed a save gate modeled on Claude Code / Codex — month-scale facts only, saved at conclusions (never mid-progress state); borderline cases ask the user; secrets never save.

**Write rules (ported from Claude Code / Gemini CLI practice):**
- **Strong-evidence gate** — before saving, the model asks *"will this still matter a month from now?"*; unsure → skip or ask the user (noise costs more than gaps)
- **Dedupe-and-update** — one topic (the same feature/bug/investigation) is one memory: the injected dated index shows what exists, and same-topic saves update it in place instead of near-duplicating
- **Dated index lines** — every entry carries `YYYY-MM-DD`, so the model reasons fresh-vs-stale at injection time
- **Secret refusal** — credentials/tokens/passwords are refused out loud, on every write path
- **Instruction-style content** — entries are imperatives for a future agent (2-5 self-contained sentences); the title is a short directive; index lines carry at most 3 tags

## When · what · which scope

**Save when**: a preference or correction is stated (corrections are the highest-value memories), a decision is made, a key number/ID appears, an error+fix closes. **Never**: secrets, transient state, anything directly readable from the repo, unconfirmed guesses.

**Which scope** — the one-line test: is this fact about *the person* or about *this project*?

| User scope `~/.dsh/memory` | Project scope `<project-root>/.dsh/memory` |
|---|---|
| Personal preferences (pnpm, Chinese comments) | Technical decisions (A over B, because C) |
| Working habits (test before commit) | Conventions (layout, naming, build commands) |
| Cross-project lessons | Key numbers / IDs (ports, servers, app IDs) |
| Communication style | Anything the team should share through the repo |

Still true in a different project? → user scope. Only true here? → project scope.

## How it works

**Two physically isolated stores** — user `~/.dsh/memory` and project `<project-root>/.dsh/memory` — that can never mix. The project root is auto-detected by a priority chain, clearest signal first:

1. `DSH_MEMORY_PROJECT_DIR` env override
2. An existing `.dsh/memory` marker above (supports nested sub-project scopes)
3. Any VCS root above: `.git` / `.svn` / `.hg`
4. The host workspace registry (DSH's official project registry)
5. The current directory itself — VCS-less projects get their own scope

**Storage layout**

```
~/.dsh/memory/                      <- user scope (personal, cross-project)
|-- MEMORY.md                       <- guarded index, newest first
|-- memories/20261004-181500-prefer-pnpm.md
<project-root>/.dsh/memory/         <- project scope (team-shared, commit it)
```

**Injection** happens at session start via `ctx.systemPrompt`: user memories always; project root-level memories always; path-tagged memories when the tag hits the session's working-directory chain **or a touched directory's chain** (see Touch activation above); untouched tags counted in the hint line; 25-entry cap on top of the scope-level guards.

## Verification

```sh
npm install && npm run build && npm test   # 64 tests, zero type errors
```

Unit + type compile against the shipped official types + runtime smoke (real `defineTool`, end-to-end save → search → read → list) + a real-cordis activation guard, with CI on Ubuntu **and** Windows.

dsh-memory happily coexists with DSH's official MCP memory options — pick whichever fits your workflow, or use both.

## License

MIT. Not affiliated with DeepSeek or Anthropic.

---

# 中文版

**给 DeepSeek Harness 装上跨会话持久记忆——Claude Code 的记忆模型：你的 agent 记得住、醒得来、项目之间不串味。纯文件、零依赖。**（[English](#english)）

## 这个插件做什么

> 你的 DSH agent 每次开会话都是"初次见面"。
> 装上 dsh-memory，它记得你。

```text
会话 1   你："记住——这个项目用 pnpm，不用 npm。"
         Agent：memory_save 已保存

会话 2   你："我们用什么包管理器？"
         Agent："pnpm——你昨天告诉我的。"   <- 从此不用重复解释
```

无服务端、无账号、无 embedding——只有纯 markdown 文件，删掉目录就是彻底遗忘。

## 亮点

### 🖥️ 可视化记忆管理器，不是一堆 markdown

打开 **Settings → Memory**：双域全部记忆一屏可搜、工作区树形展开（嵌套子项目自动发现）、子文件夹分组、护栏仪表实时可见（行数 / KB / 文件数）。**面板内直接**新增、改写、打标签、删除任意记忆——和 agent 工具调用走同一条带护栏管线，你在界面改的就是模型下次看到的。

### 👆 触碰激活——CLAUDE.md 语义（v0.13）

项目记忆带子目录标签。标签命中会话工作目录（含祖先链）时注入——**会话触碰它的那一刻也注入**：一次 `read`/`edit`/`write`/`grep`/`glob`/`bash`/`pwsh` 调用进了 `frontend/src`，`[frontend]` 和 `[frontend/src]` 立即激活并保持到会话结束。单调递增、会话恢复后仍在——和嵌套 CLAUDE.md 完全同理，由你实际做了什么触发，而不只是启动时 `cd` 在哪。

未触碰区域不静默隐藏，始终提示：`+3 more tagged to areas you haven't touched — memory_search surfaces them.`

### 🧠 会话级——读写同桶

每个会话的提示词携带**它自己工作区**的记忆，保存也落进同一个工作区——多会话 web 宿主零串味。

### 📉 天生防膨胀

根级记忆恒注入；区域记忆工作/触碰才加载；注入 25 条上限 + 硬护栏（每域 200 行 / 25KB 索引、500 条）——记得再多也不撑爆上下文。

### 🔒 管线内置安全

原子写入（崩溃不留半截文件）· **所有**写入路径拒存密钥（面板也算）· 面板 API 跨源 + method 双栅栏 · 防 id 路径穿越 · `$HOME`、盘符根、tmp 目录永不成为项目作用域（Windows 感知）。

### 🪶 零依赖

没有要部署的、没有会坏的。精简宿主优雅降级——可选宿主服务全部防御式读取，缺了工具照常工作。

## 快速开始

**前置**：先装 DSH 本体——`npm install -g @deepseek-ai/dsh`（源码检出则命令加 `pnpm` 前缀）。

```sh
dsh plugin --profile web add @fooxe/dsh-memory        # 已装 DSH CLI
pnpm dsh plugin --profile web add @fooxe/dsh-memory   # 源码检出方式
```

`--profile` **必填**且放在 `add` 前面——填你实际启动的 profile（Web 界面就是 `web`；已有哪些看 `~/.dsh/profiles/`）。

装完**必须重启 DSH**（工具只在启动时注册），再开新会话说*"记住我喜欢 pnpm"*验证。`~/.dsh/memory/MEMORY.md` 随之出现；项目内决策落在 `<项目根>/.dsh/memory/`——提交版本库全组共享。

### 安装排障（每行来自真实安装实测）

| 症状 | 解法 |
|---|---|
| `dsh: command not found` | DSH 本体没装，看前置步骤 |
| `required option '--profile <name>'` | 参数放在子命令**前面**：`dsh plugin --profile web add ...` |
| pnpm `ERR_P..._STORE: Unexpected store location` | 终端 pnpm 与 DSH 自带（11.7.0）不一致——删掉整个 profile 目录（`~/.dsh/profiles/web`）重跑 `plugin add`，全新重建 |
| 装了也重启了还是没有记忆工具 | 看启动日志 `warning: ... did not activate`；跑 `dsh --profile web --dump-config \| grep fooxe` 确认在插件树里；仍在就把日志发 issue |
| `ERR_PNPM_IGNORED_BUILDS` | 对本插件无害（零原生依赖）；profile 目录跑 `pnpm approve-builds` 清掉 |
| `plugin add` 装到**旧版本** | 默认源（镜像）滞后。显式官方源：`npx pnpm@11.7.0 add @fooxe/dsh-memory@latest --registry=https://registry.npmjs.org`；或 `~/.npmrc` 加 `@fooxe:registry=https://registry.npmjs.org` |

## 四个工具

| 工具 | 作用 |
|---|---|
| `memory_save` | 保存持久记忆；项目内默认存项目级，否则存用户级 |
| `memory_search` | 大小写不敏感关键词检索（id/标题/标签/正文，跨双域） |
| `memory_read` | 完整读取——字段与 Claude Code 官方 `project_memory_read` 一致（`content?`、`local_file?`、`size_bytes`、`updated_at`、`truncated`） |
| `memory_list` | 双域最近记忆列表（新→旧） |

工具描述内置保存门槛（参照 Claude Code / Codex）——只存月度级稳定事实、结论时刻保存（过程状态不存）、拿不准先问用户；密钥永不存。

**写入规则（移植自 Claude Code / Gemini CLI 实践）：**
- **强证据门槛**——存前自问“一个月后还有用吗？”，不确定就跳过或先问用户（噪音比缺口更贵）
- **同主题原地更新**——一个主题（同一功能/缺陷/调查）只留一条记忆：注入的带日期索引就是现存清单，同主题保存原地更新而非近似复制
- **日期索引**——每条带 YYYY-MM-DD，注入时模型可推理新旧
- **密钥拒存**——凭据/令牌/密码一律拒绝并明说，覆盖所有写入路径
- **指令式内容**——记忆是写给未来 agent 的祈使句（2-5 句自包含）；标题=短指令；索引行标签至多 3 个

## 何时记 · 记什么 · 记哪级

**何时记**：偏好/纠正出现（纠正是最高价值记忆）、决策诞生、关键数字/ID 出现、踩坑+解法闭环。**永不记**：密钥、临时状态、代码里直接能读到的、未证实的猜测。

**记哪级**——一句话判定：关于"这个人"还是"这个工程"？

| 记用户级 `~/.dsh/memory` | 记项目级 `<项目根>/.dsh/memory` |
|---|---|
| 个人偏好（我用 pnpm、注释用中文） | 技术决策（用 A 方案，因为 C） |
| 工作习惯（先跑测试再提交） | 项目约定（目录结构、命名、构建命令） |
| 跨项目经验（"这类库都有 X 坑"） | 关键数字/ID（端口、服务器、AppID） |
| 沟通风格 | 一切该随版本库共享给团队的 |

换个项目这条还成立？→ 用户级。只在这里成立？→ 项目级。

## 工作原理

**两个物理隔离的存储域**——用户级 `~/.dsh/memory` + 项目级 `<项目根>/.dsh/memory`——永不混淆。项目根按优先级链自动判定，越明确的信号越优先：

1. `DSH_MEMORY_PROJECT_DIR` 环境变量
2. 向上找已存在的 `.dsh/memory` 标记（支持嵌套子项目）
3. 向上找任意 VCS 根：`.git` / `.svn` / `.hg`
4. 宿主 workspace 注册表（DSH 官方项目注册表）
5. 当前目录兜底——无 VCS 项目也拥有自己的作用域

**存储布局**

```
~/.dsh/memory/                      <- 用户级（个人，跨项目）
|-- MEMORY.md                       <- 护栏索引，新→旧
|-- memories/20261004-181500-prefer-pnpm.md
<项目根>/.dsh/memory/               <- 项目级（团队共享，随版本库提交）
```

**注入**发生在会话启动时（`ctx.systemPrompt`）：user 域记忆恒注入；项目根级恒注入；带路径标签的按"命中工作目录链 **或 触碰目录链**"注入（见上方触碰激活）；未触碰的计数进提示行；注入另有 25 条上限叠在域级护栏之上。

## 验证

```sh
npm install && npm run build && npm test   # 64 项测试，0 类型错误
```

单元 + 对官方类型真实编译 + 运行时冒烟（真实 `defineTool`，save → search → read → list 端到端）+ 真实 cordis 激活守卫；CI 跑 Ubuntu **和** Windows。

与 DSH 官方 MCP 记忆方案完全共存——按工作流任选，或两者同用。MIT 协议，与 DeepSeek、Anthropic 无关联。


### 自用版 26.10.29-lhg：记忆总览

完整 Memory 页面默认展示范围分布（条形图 / 按记录数量分区的色块图）、用途占比、用户与项目卡片、现有索引容量。卡片预览来自列表摘要，正文仍在选中记录后按需读取；空项目可直接新增第一条记录。点击范围或用途进入记录列表，返回时保留筛选；设置页继续使用紧凑管理布局。沿用宿主浅暗色与线性图标，没有新增后台分析、数据库或常驻提示。

统计来自当前已登记/发现范围的列表快照；索引容量使用服务返回的字节数及上限。卡片标签是已有列表标签，不声称完整标签统计。未引入活动热力图、关系推断、访问热度或 /dream 功能。
