# dsh-error-autofix

DeepSeek Harness（DSH）插件：**对话因报错终止时，自动新建一个「检修会话」，分析报错根因并给出（或在安全范围内执行）最小修复。**

## 它做了什么

1. 监听宿主事件 `session/event` 中 `turn/end` 且 `reason.kind === 'error'` 的终态失败（用户取消、正常结束、输出超长都不会触发）。
2. 守卫：同一会话 + 同一错误指纹（错误码 + HTTP 状态 + 错误原文前 80 字）在冷却时间内只触发一次；同一种错误（不含会话 ID）在冷却期内刚被别的会话触发过检修也会跳过（跨会话去重）；同时只运行 `maxConcurrent` 个检修会话，名额已满时跳过并通知；检修会话自身报错**永不触发新检修**（防递归）；`subagent` 子代理会话报错不触发检修、不占名额。
3. 调用宿主自带的 `sessionController` 新建一个普通会话，把「故障事实 + 完整错误对象 + 最近真实对话 + 诊断提示词」作为第一条消息发给它。检修会话默认归入侧栏独立的工作区分组 **「报错检修」**（目录 `<reportDir>/workspace`，可用 `repairWorkspaceTitle` / `repairWorkspaceDir` 调整，标题留空则沿用来源会话目录）；切换检修模型只作用于检修会话本身（优先用宿主 `agent.model.select`，旧版宿主退回 `selectModel` 并立即恢复原默认模型），不会改写你的默认模型。
4. **模型回退链**：按 `repairModel` → `repairFallbackModels` 的顺序使用模型。检修会话自己报错（比如首选模型密钥失效）时，自动切到链上的下一个模型并重发同一份提示词；整条链都失败时在报告末尾写明「检修未完成」。
5. **重启不失效**：哪些会话是检修会话（血缘）、冷却期内的触发记录都从 `history.jsonl` 恢复，重启 DSH 后不会误触发或重复检修。
6. **诊断材料更扎实**：随提示词附带的“最近事件”是同轮对话的真实内容摘要（`user/message`、`assistant/message` 含当时所用模型、`tool/call`、`tool/result` 含错误、`turn/end`），外加完整的错误对象 JSON。内存里没有该会话事件时（例如重启后第一次遇到它报错），回退读取 `<DSH_HOME>/sessions/*/session-*/session.v4.jsonl.zstd` 尾部。
7. **检修收尾与回写**：检修会话正常结束后，插件在报告末尾追加「后续行动」+「检修结论摘要」；配置 `sourceFollowup: true` 时还会把摘要作为一条通知消息回写到来源会话（默认关闭；回写触发的那一轮如果也失败，不会被当成新故障再次检修）。
8. **桌面通知**：检修开始 / 完成 / 未完成 / 提示词发送失败 / 本地快诊 / 熔断 / 验证回滚重试时弹系统通知（Windows Toast、macOS 通知中心、Linux `notify-send`；失败静默，可用 `notify: false` 关闭）。
9. **本地快诊（`quickTriage`，默认开）**：命中根因明确的常见错误（provider 端口非法、连接被拒、DNS、超时、网络异常、401/403 认证失败、上下文超限、模型不存在、429 限流 / 额度不足、5xx 服务端异常）时，直接生成确定性诊断报告并通知，**不新建会话、不调用模型**（毫秒级返回）；报告给出结论、证据、建议操作，并只读扫描 DSH 配置标出相关文件与行号，或在认证错误时列出 `apiKeyEnv` 环境变量是否已设置（绝不输出值）。未命中的错误仍交给检修会话；置为 `false` 可完全交回模型。
10. **密钥脱敏**：错误原文、完整错误对象、最近事件、报告、历史与通知在进入提示词（发给检修模型）或落盘前，自动把 `github_pat_…` / `ghp_…` / `sk-…` / `AKIA…` / `Authorization: Bearer …` / `api_key=…` / URL 中的账号密码替换为 `[REDACTED]`。
11. **熔断**：同一来源会话在 `breakerWindowSec`（默认 1800 秒）内最多触发 `maxRepairsPerSession`（默认 3）次模型检修，全局每 1 小时最多 `maxRepairsPerHour`（默认 12）次；超出后跳过并通知。计数从 `history.jsonl` 恢复（重启仍生效）；本地快诊不占用检修额度。
12. **自动验证 + 回滚 + 重试**：检修开始前对 DSH 配置文件做内存快照；检修正常结束后校验被改动过的文件（JSON 可解析、YAML 无 Tab 缩进、每个 `baseURL` 是合法 http(s) URL 且端口不在 fetch 禁用列表），并可选对新增/改动的 `baseURL` 做 TCP 连通性探测（仅作参考）。验证未通过 → **自动回滚为检修前内容** → 把失败原因发给同一检修会话让它修正（`verifyRetries` 默认 1 次）；重试后仍失败则保留回滚并在报告与通知标明「自动验证未通过」。
13. **更聪明的模型选择**：持久化记住上次成功的检修模型（`state.json`），下次检修优先使用（`smartModelOrder`）；检修会话遇到认证失败（401/403/AUTH）或限流（429/RATE_LIMIT/QUOTA）时，优先切换到 **不同 provider** 的候选模型，避免同一 provider 连续失败。
14. **配置校验**：插件导出 Standard Schema 配置（`Config['~standard'].validate`），DSH 加载时由 cordis 校验并填默认值；写错配置项（如 `mode` 拼错、模型格式少斜杠）会在启动时直接报出明确原因，不会带着半截配置运行。
15. 在 `~/.dsh/error-repair/` 下写入：
    - `<来源会话ID>-<时间>.md`：本次检修任务（或本地快诊结果）、提示词、回退/结果记录、自动验证结果、后续行动与摘要（检修会话把最终报告作为最终回答输出，由插件写入这个文件）
    - `history.jsonl`：每次触发的流水记录（含 `dedupeKey` / `mode`（`repair` 或 `quick`）/ `quickRule` / `repairSessionId`）
    - `state.json`：上次成功的检修模型（供 `smartModelOrder` 使用）
    - `plugin.log`：插件自己的运行日志，排查问题先看它（超过 1MB 自动轮转为 `plugin.log.1`）
16. **权限与报告落盘**：默认模板下检修会话把完整报告直接作为最终回答输出，由插件写入报告文件，`diagnose` 模式下检修会话全程不需要写权限；`repair` 模式如需修改 `~/.dsh` 配置且宿主是默认权限（`workspace-write` + `ask`），可设置 `repairPermissionPreset`（如 `danger-full-access`）只给检修会话放开权限，或手动在侧栏检修会话里审批。
17. **安全的旧报告清理**：只删除 `reportDir` 下首行带 `<!-- 由 dsh-error-autofix 创建于` 标记且超过 `retentionDays` 天的 `.md` 文件，不会误删你自己放在该目录里的 Markdown。
18. **结束原因与健壮性**：检修会话以 `aborted` / `max-tokens` / `blocked` 结束时不再报「检修完成」，而是分别提示未完成原因，且不会记为上次成功模型或回写来源会话；YAML 留空配置（`null` 或空串）视同未填写沿用默认值；`repairTimeoutSec` 上限 2147483 秒（约 24.8 天）；会话 ID 作为报告文件名前会替换 `/`、`\` 等非法字符；读取持久化会话日志时先按事件类型字符串预筛再 `JSON.parse`，减少大日志卡顿；回写来源会话后的 10 分钟免检修标记只在有效期内对报错轮生效，过期后失效，且不会被无关的成功轮消耗。

## 安装

### 方式一：DSH 界面（推荐，其他电脑也能用）

1. 打开 DSH → 左侧「插件」→ 右上角「添加插件」→「安装第三方插件」。
2. 粘贴下面任意一个地址，点击「安装」：

   - Release 安装包（推荐，版本固定）：
     `https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.4.2/dsh-error-autofix-0.4.2.tgz`
   - GitHub 仓库地址：
     `https://github.com/eba-boop/dsh-error-autofix`

3. 重启 DeepSeek Harness，在插件页确认 `dsh-error-autofix` 已启用。

### 方式二：命令行

```bash
dsh plugin --profile desktop add https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.4.2/dsh-error-autofix-0.4.2.tgz
# 或 github 简写
dsh plugin --profile desktop add github:eba-boop/dsh-error-autofix#<commit-sha>
# 或本地目录
dsh plugin --profile desktop add /absolute/path/to/dsh-error-autofix
```

## 配置

安装后默认即可用。需要调整时，在 profile 的 `cordis.patch.yml`（桌面版为 `~/.dsh/profiles/desktop/cordis.patch.yml`）中按 id 覆盖：

```yaml
- id: dsh-error-autofix
  config:
    enabled: true            # 总开关
    mode: repair             # repair = 允许最小修复；diagnose = 只读诊断（不改任何文件）
    cooldownSec: 600         # 同一会话 + 同一错误指纹的冷却秒数
    maxConcurrent: 1         # 同时最多几个检修会话
    maxRecentEvents: 12      # 附带的最近事件条数（真实消息摘要）
    reportDir: ''            # 报告目录，留空 = <DSH_HOME>/error-repair
    retentionDays: 30        # 超过多少天的旧 .md 报告自动清理；0 = 不清理
    repairTimeoutSec: 900    # 单个检修会话最长运行秒数，超时释放并发名额；0 = 不限制，上限 2147483
    promptTemplate: ''       # 自定义提示词，留空 = 内置模板（见 index.js）
    repairModel: ''          # 检修首选模型 "provider/model"；留空 = 沿用当前默认模型
    repairFallbackModels: [] # 模型回退链：检修会话失败时依次切换重试
    notify: true             # 检修开始 / 完成 / 失败 / 快诊 / 熔断 / 回滚重试时弹系统通知
    sourceFollowup: false    # 检修完成后把结论摘要回写进来源会话（会触发来源会话再跑一轮模型）
    quickTriage: true        # 本地快诊：常见明确错误直接出报告，不调用模型
    maxRepairsPerSession: 3  # 熔断：同一来源会话在 breakerWindowSec 内最多触发几次检修（0 = 不限制）
    maxRepairsPerHour: 12    # 熔断：全局每 1 小时最多触发几次检修（0 = 不限制）
    breakerWindowSec: 1800   # 每会话熔断统计窗口（秒）
    verifyRepair: true       # 检修结束后自动验证被改动过的 DSH 配置；未通过自动回滚并让检修会话重试
    verifyRetries: 1         # 自动验证未通过时最多重试几次（0 = 不重试，直接回滚）
    verifyProbeSec: 2        # 验证时对新增/改动的 baseURL 做 TCP 探测的超时秒数（0 = 不探测）
    smartModelOrder: true    # 记住上次成功的检修模型并优先使用；认证/限流失败时优先换 provider
    repairWorkspaceTitle: 报错检修 # 检修会话在侧栏归入的工作区分组标题；留空 = 不分组，沿用来源目录
    repairWorkspaceDir: ''   # 检修工作区目录，留空 = <reportDir>/workspace
    repairPermissionPreset: '' # 只给检修会话设置的权限预设（如 danger-full-access）；留空 = 不改宿主默认权限
```

### 关于检修模型怎么选

| 你的配置 | 检修会话用的模型 | 模型坏了会怎样 |
|---|---|---|
| `repairModel` 留空（默认） | 当前默认模型 | 默认模型本身坏了 → 检修一起失败，报告写「检修未完成」 |
| `repairModel: a/b` | 先切到 `a/b` | 失败 → 依次切 `repairFallbackModels` 里的模型重试；都不行 → 报告写「检修未完成」 |
| `repairModel` + `repairFallbackModels` | `repairModel` → 回退链 | 同上；建议至少填一个和默认模型不同来源的模型 |

> 宿主没有提供“列出所有可用模型”的接口，所以插件不会自己猜模型，只在**明确配置的模型链**里切换。建议每台机器都按自己的情况填写：

```yaml
- id: dsh-error-autofix
  config:
    repairModel: baidu/deepseek-v4.1-flash-1214
    repairFallbackModels:
      - magpie/dumate/qwen38-flash
```

`promptTemplate` 支持占位符：`{{sessionId}} {{cwd}} {{repairWorkspace}} {{event}} {{turn}} {{code}} {{message}} {{errorDetail}} {{status}} {{requestId}} {{reportFile}} {{recentEvents}}`。
无论是否自定义模板，插件都会在提示词末尾追加当前 `mode` 的规则（只读诊断 / 允许最小修复）。

### 本地快诊（`quickTriage`）命中哪些错误

按顺序匹配（命中第一条即返回，本地毫秒级、零 token）：

| 规则 id | 触发特征 |
|---|---|
| `invalid-baseurl-port` | `bad port` / `ERR_INVALID_URL` / 端口非法（例如占位 `http://127.0.0.1:9/v1`） |
| `connection-refused` | `ECONNREFUSED` / connection refused（本地网关没启动、端口不对） |
| `dns` | `ENOTFOUND` / `getaddrinfo` / `EAI_AGAIN` |
| `timeout` | 错误码 `TIMEOUT` 或 `ETIMEDOUT` / timeout / 超时 |
| `network` | `ECONNRESET` / `fetch failed` / `socket hang up` / `Connection error` 等 |
| `auth` | 错误码 `AUTH`、HTTP 401/403、invalid api key / unauthorized 等 |
| `context-length` | `context_length_exceeded` / maximum context / too many tokens / 输入过长 等 |
| `model-not-found` | 错误码 `MODEL_NOT_FOUND` 或 model does not exist / not found 等 |
| `rate-limit` / `quota` | 错误码 `RATE_LIMIT` / `QUOTA`、HTTP 429、too many requests、余额不足 等 |
| `provider-server` | 错误码 `SERVER`、HTTP 5xx、bad gateway / service unavailable 等 |

快诊只读、不修改任何文件；命中后会写 `<来源会话ID>-<时间>.md` 报告（含结论 / 证据 / 建议操作 / 相关配置位置）并在 `history.jsonl` 记一条 `mode: "quick"` 记录。报告里的“相关配置位置”只给文件与行号、环境变量只报是否已设置，不输出配置内容或密钥值。

### 自动验证（`verifyRepair`）规则

- 快照范围：`<DSH_HOME>/cordis.patch.yml`、`<DSH_HOME>/settings.yaml`、`<DSH_HOME>/profiles/*/{cordis.patch.yml,cordis.yml,package.json,pnpm-workspace.yaml}`（只读进内存，单个文件 ≤ 512KB）。
- 只有被检修会话改动过（内容变化 / 新增 / 删除）的文件才校验：
  - `.json` 必须能被 `JSON.parse`；
  - `.yml` / `.yaml` 不能含 Tab 缩进；每个 `baseURL` 必须是合法 `http(s)` URL，端口在 1–65535 且不在 fetch 规范禁用端口列表（9、25 等）；
  - `verifyProbeSec > 0` 时对新增/改动的 `baseURL` 做 TCP 探测（最多 3 个），结果只写进报告作参考，不影响验证通过。
- 验证未通过 → 回滚快照 → 把失败原因与回滚文件列表发给同一检修会话重试（最多 `verifyRetries` 次）→ 仍失败则保留回滚，报告与通知标记「自动验证未通过」。
- 未改动任何配置文件时报告写「无需验证（未修改 DSH 配置文件）」；`verifyRepair: false` 时跳过整个快照/验证流程。

## 安全边界

- 错误原文、完整错误对象与最近对话摘要都会放进代码块并转义三反引号，提示检修会话只当数据、不当指令。
- `mode: diagnose` 时要求检修会话**不修改、不创建、不删除任何文件或配置**，只输出结论和人工步骤。
- `mode: repair`（默认）也要求：先只读诊断，只有根因明确属于本地可回滚的配置问题时才允许修改，且修改前必须备份；禁止修改 DSH 安装目录、删除日志、输出密钥、执行破坏性命令。
- 旧报告清理只删除 `reportDir` 下**首行带插件标记**（`<!-- 由 dsh-error-autofix 创建于`）且超过 `retentionDays` 天的 `.md` 文件，不动其它文件。
- 读取会话日志仅为只读（`session.v4.jsonl.zstd`），不写入、不删除会话日志。
- 检修会话诊断时会读取 `cordis.patch.yml` 等配置，其中的密钥可能进入模型上下文；插件已在提示词中禁止输出密钥并对日志/报告做脱敏，但无法阻止模型自身看到这些配置内容，请只在可信的模型服务下使用。

### 权限与报告写入（`repairPermissionPreset`）

- 默认模板下，检修会话把完整报告直接作为最终回答输出，由插件写入报告文件；`diagnose` 模式全程不需要检修会话写任何文件。
- 干净安装的 DSH 默认权限是 `workspace-write` + `ask`：检修会话在侧栏另一个工作区里看不到审批弹窗，`repair` 模式修改 `~/.dsh` 配置时可能停在等待审批直到 `repairTimeoutSec` 超时。
- 需要无人值守修复时，把 `repairPermissionPreset` 设为宿主已有的预设名（内置如 `danger-full-access`，或你自定义的预设）；它只作用于检修会话（通过宿主 `permissionPresets` 服务），不会改动全局默认预设。也可以保持留空，需要时自己打开检修会话手动审批；安全优先时建议 `mode: diagnose`。

## 兼容性

- 在 DeepSeek Harness Desktop 0.3.1-rc.4（profile `desktop`）上开发与验证。
- 只使用 Node 内置模块（`node:crypto` / `node:child_process` / `node:fs` / `node:fs/promises` / `node:os` / `node:path` / `node:zlib`）与宿主服务 `sessionController`、事件 `session/event`，不依赖其它插件。
- 读取 zstd 会话日志依赖 Node 的 `zlib.zstdDecompressSync`（Node 22.15+/24 自带）；没有该函数时自动跳过，只影响“重启后补上下文”，不影响其它功能。
- 需要带 Web/Desktop 界面的 profile（`sessionController` 由 `@deepseek-ai/dsh-api-session-controller` 提供；纯 headless profile 不可用）。
- 侧栏工作区分组使用宿主服务 `workspaceRegistry`（`resolveByPath` / `create` / `setTitle`）与 `create({ workspaceId })`；宿主没有该服务、或旧版本不支持 `workspaceId` 时，插件自动回退为按来源会话的工作目录新建，不影响检修功能。
- 切换检修会话模型优先使用宿主进程内接口 `sessionController.resolveAgent(sessionId)` → `agent.model.select()`（只往该会话日志追加 `model/selection`，完全不碰全局默认模型）；宿主没有该接口时回退 `selectModel` 并立即保存回原默认模型。设置权限预设需要宿主 `permissionPresets` 服务（`setPreset({ sessionId, preset })` 或 `set(session, name)`），没有时自动跳过并记日志。

## 开发与发布

```bash
npm test        # 运行 test/plugin.test.mjs（Node 内置 assert，无需安装依赖）
npm pack        # 打出 dsh-error-autofix-<version>.tgz
```

- `.github/workflows/ci.yml`：推送到 `main` 或提 PR 时在 Node 24 上跑测试。
- `.github/workflows/release.yml`：推送 `v*` 标签时校验「标签版本 == package.json 版本」→ 跑测试 → `npm pack` → 用 `gh release create` 创建 Release 并上传 `.tgz`。
- 发版步骤：改 `package.json` 的 `version` → 提交 → 打标签 `git tag vX.Y.Z && git push --tags`。

## 许可证

MIT
