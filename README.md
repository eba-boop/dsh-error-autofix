# dsh-error-autofix

DeepSeek Harness（DSH）插件：**对话因报错终止时，自动新建一个「检修会话」，分析报错根因并给出（或在安全范围内执行）最小修复。**

## 它做了什么

1. 监听宿主事件 `session/event` 中 `turn/end` 且 `reason.kind === 'error'` 的终态失败（用户取消、正常结束、输出超长都不会触发）。
2. 守卫：同一会话 + 同一错误指纹（错误码 + HTTP 状态 + 错误原文前 80 字）在冷却时间内只触发一次；同时只运行 `maxConcurrent` 个检修会话；检修会话自身报错**永不触发新检修**（防递归）。
3. 调用宿主自带的 `sessionController` 新建一个普通会话，把「故障事实 + 完整错误对象 + 最近真实对话 + 诊断提示词」作为第一条消息发给它。检修会话默认归入侧栏独立的工作区分组 **「报错检修」**（目录 `<reportDir>/workspace`，可用 `repairWorkspaceTitle` / `repairWorkspaceDir` 调整，标题留空则沿用来源会话目录）；切换检修模型后会把用户原来的默认模型恢复回去，不污染日常对话。
4. **模型回退链**：按 `repairModel` → `repairFallbackModels` 的顺序使用模型。检修会话自己报错（比如首选模型密钥失效）时，自动切到链上的下一个模型并重发同一份提示词；整条链都失败时在报告末尾写明「检修未完成」。
5. **重启不失效**：哪些会话是检修会话（血缘）、冷却期内的触发记录都从 `history.jsonl` 恢复，重启 DSH 后不会误触发或重复检修。
6. **诊断材料更扎实**：随提示词附带的“最近事件”是同轮对话的真实内容摘要（`user/message`、`assistant/message` 含当时所用模型、`tool/call`、`tool/result` 含错误、`turn/end`），外加完整的错误对象 JSON。内存里没有该会话事件时（例如重启后第一次遇到它报错），回退读取 `<DSH_HOME>/sessions/*/session-*/session.v4.jsonl.zstd` 尾部。
7. **检修收尾与回写**：检修会话正常结束后，插件在报告末尾追加「后续行动」+「检修结论摘要」；配置 `sourceFollowup: true` 时还会把摘要作为一条通知消息回写到来源会话（默认关闭；回写触发的那一轮如果也失败，不会被当成新故障再次检修）。
8. **桌面通知**：检修开始 / 完成 / 未完成 / 提示词发送失败时弹系统通知（Windows Toast、macOS 通知中心、Linux `notify-send`；失败静默，可用 `notify: false` 关闭）。
9. **配置校验**：插件导出 Standard Schema 配置（`Config['~standard'].validate`），DSH 加载时由 cordis 校验并填默认值；写错配置项（如 `mode` 拼错、模型格式少斜杠）会在启动时直接报出明确原因，不会带着半截配置运行。
10. 在 `~/.dsh/error-repair/` 下写入：
    - `<来源会话ID>-<时间>.md`：本次检修任务、提示词、回退/结果记录、后续行动与摘要（检修会话会把最终报告写回这个文件）
    - `history.jsonl`：每次触发的流水记录（含 `dedupeKey` / `mode` / `repairSessionId`）
    - `plugin.log`：插件自己的运行日志，排查问题先看它

## 安装

### 方式一：DSH 界面（推荐，其他电脑也能用）

1. 打开 DSH → 左侧「插件」→ 右上角「添加插件」→「安装第三方插件」。
2. 粘贴下面任意一个地址，点击「安装」：

   - Release 安装包（推荐，版本固定）：
     `https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.3.1/dsh-error-autofix-0.3.1.tgz`
   - GitHub 仓库地址：
     `https://github.com/eba-boop/dsh-error-autofix`

3. 重启 DeepSeek Harness，在插件页确认 `dsh-error-autofix` 已启用。

### 方式二：命令行

```bash
dsh plugin --profile desktop add https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.3.1/dsh-error-autofix-0.3.1.tgz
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
    repairTimeoutSec: 900    # 单个检修会话最长运行秒数，超时释放并发名额；0 = 不限制
    promptTemplate: ''       # 自定义提示词，留空 = 内置模板（见 index.js）
    repairModel: ''          # 检修首选模型 "provider/model"；留空 = 沿用当前默认模型
    repairFallbackModels: [] # 模型回退链：检修会话失败时依次切换重试
    notify: true             # 检修开始 / 完成 / 失败时弹系统通知
    sourceFollowup: false    # 检修完成后把结论摘要回写进来源会话（会触发来源会话再跑一轮模型）
    repairWorkspaceTitle: 报错检修 # 检修会话在侧栏归入的工作区分组标题；留空 = 不分组，沿用来源目录
    repairWorkspaceDir: ''   # 检修工作区目录，留空 = <reportDir>/workspace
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

## 安全边界

- 错误原文、完整错误对象与最近对话摘要都会放进代码块并转义三反引号，提示检修会话只当数据、不当指令。
- `mode: diagnose` 时要求检修会话**不修改、不创建、不删除任何文件或配置**，只输出结论和人工步骤。
- `mode: repair`（默认）也要求：先只读诊断，只有根因明确属于本地可回滚的配置问题时才允许修改，且修改前必须备份；禁止修改 DSH 安装目录、删除日志、输出密钥、执行破坏性命令。
- 旧报告清理只删除 `reportDir` 下超过 `retentionDays` 天的 `.md` 文件，不动其它文件。
- 读取会话日志仅为只读（`session.v4.jsonl.zstd`），不写入、不删除会话日志。

## 兼容性

- 在 DeepSeek Harness Desktop 0.3.1-rc.4（profile `desktop`）上开发与验证。
- 只使用 Node 内置模块（`node:crypto` / `node:child_process` / `node:fs` / `node:fs/promises` / `node:os` / `node:path` / `node:zlib`）与宿主服务 `sessionController`、事件 `session/event`，不依赖其它插件。
- 读取 zstd 会话日志依赖 Node 的 `zlib.zstdDecompressSync`（Node 22.15+/24 自带）；没有该函数时自动跳过，只影响“重启后补上下文”，不影响其它功能。
- 需要带 Web/Desktop 界面的 profile（`sessionController` 由 `@deepseek-ai/dsh-api-session-controller` 提供；纯 headless profile 不可用）。
- 侧栏工作区分组使用宿主服务 `workspaceRegistry`（`resolveByPath` / `create` / `setTitle`）与 `create({ workspaceId })`；宿主没有该服务、或旧版本不支持 `workspaceId` 时，插件自动回退为按来源会话的工作目录新建，不影响检修功能。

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
