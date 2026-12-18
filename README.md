# dsh-error-autofix

DeepSeek Harness（DSH）插件：**对话因报错终止时，自动新建一个「检修会话」，分析报错根因并给出（或在安全范围内执行）最小修复。**

## 它做了什么

1. 监听宿主事件 `session/event` 中 `turn/end` 且 `reason.kind === 'error'` 的终态失败（用户取消、正常结束、输出超长都不会触发）。
2. 做防抖与防循环守卫：同一会话 + 同一错误码在冷却时间内只触发一次；同时只运行一个检修会话；检修会话自身报错永不触发。
3. 调用宿主自带的 `sessionController` 新建一个普通会话（与在界面点“新建会话”等价），把「故障事实 + 最近事件 + 诊断提示词」作为第一条消息发给它。若配置了 `repairModel`（`provider/model`），会先给检修会话显式切换模型，避免沿用“刚坏掉的那个默认模型”。
4. 在 `~/.dsh/error-repair/` 下写入：
   - `<来源会话ID>-<时间>.md`：本次检修任务与提示词（检修会话会把最终报告写回这个文件）
   - `history.jsonl`：每次触发的流水记录

## 安装

### 方式一：DSH 界面（推荐，其他电脑也能用）

1. 打开 DSH → 左侧「插件」→ 右上角「添加插件」→「安装第三方插件」。
2. 粘贴下面任意一个地址，点击「安装」：

   - Release 安装包（推荐，版本固定）：
     `https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.1.0/dsh-error-autofix-0.1.0.tgz`
   - GitHub 仓库地址：
     `https://github.com/eba-boop/dsh-error-autofix`

3. 重启 DeepSeek Harness，在插件页确认 `dsh-error-autofix` 已启用。

### 方式二：命令行

```bash
dsh plugin --profile desktop add https://github.com/eba-boop/dsh-error-autofix/releases/download/v0.1.0/dsh-error-autofix-0.1.0.tgz
# 或 github 简写
dsh plugin --profile desktop add github:eba-boop/dsh-error-autofix#<commit-sha>
# 或本地目录
dsh plugin --profile desktop add /absolute/path/to/dsh-error-autofix
```

安装完成后，在 profile 中加一行覆盖即可指定检修模型（见下方“配置”）：

```yaml
- id: dsh-error-autofix
  config:
    repairModel: magpie/dumate/qwen38-flash   # 改成你机器上「已知可用」的 provider/model
```

## 配置

安装后默认即可用。需要调整时，在 profile 的 `cordis.patch.yml`（桌面版为 `~/.dsh/profiles/desktop/cordis.patch.yml`）中按 id 覆盖：

```yaml
- id: dsh-error-autofix
  config:
    enabled: true          # 总开关
    cooldownSec: 600       # 同一会话 + 同一错误码的冷却秒数
    maxConcurrent: 1       # 同时最多几个检修会话
    maxRecentEvents: 12    # 附带的最近事件条数
    reportDir: ''          # 报告目录，留空 = <DSH_HOME>/error-repair
    promptTemplate: ''     # 自定义提示词，留空 = 内置模板（见 index.js）
    repairModel: ''        # 检修会话使用的模型 "provider/model"；留空 = 沿用当前默认模型
```

> 建议把 `repairModel` 设为一个**已知可用**的模型（例如 `magpie/dumate/qwen38-flash`）。否则当默认模型本身就是故障原因（密钥失效、地址写错等）时，检修会话会沿用同一个坏模型，一起失败。

`promptTemplate` 支持占位符：`{{sessionId}} {{cwd}} {{event}} {{turn}} {{code}} {{message}} {{status}} {{requestId}} {{reportFile}} {{recentEvents}}`。

## 兼容性

- 在 DeepSeek Harness Desktop 0.3.0-rc.4（profile `desktop`）上开发与验证。
- 只使用 Node 内置模块（`node:crypto` / `node:fs/promises` / `node:os` / `node:path`）与宿主服务 `sessionController`、事件 `session/event`，不依赖其它插件。
- 需要带 Web/Desktop 界面的 profile（`sessionController` 由 `@deepseek-ai/dsh-api-session-controller` 提供；纯 headless profile 不可用）。

## 安全边界

- 默认提示词要求检修会话**先只读诊断**，只有根因明确属于本地可回滚的配置问题时才允许修改，且修改前必须备份；禁止修改 DSH 安装目录、删除日志、输出密钥、执行破坏性命令。
- 若要让它完全只读，把 `promptTemplate` 改为只输出报告、不允许改文件的版本即可。

## 许可证

MIT
