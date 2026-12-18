/**
 * dsh-error-autofix — DeepSeek Harness 插件
 *
 * 当对话以报错结束（durable 事件 turn/end 且 reason.kind === 'error'）时，
 * 自动通过宿主自带的 sessionController 新建一个「检修会话」（和点“新建会话”等价），
 * 把故障事实 + 最近事件 + 诊断提示词发给它，让新会话定位根因并给出（或在安全范围内执行）最小修复。
 *
 * 设计要点：
 * - 不依赖任何 @deepseek-ai/* 运行时包，只用 Node 内置模块，方便从本地目录 / GitHub / tarball 安装。
 * - 只监听终态失败（turn/end error），不在 agent/request-error 上触发（那是重试点，会被内置重试处理）。
 * - 守卫：同一 会话+错误码 冷却；同时只跑 maxConcurrent 个；检修会话自身报错永不触发（防递归）。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'dsh-error-autofix'

const DEFAULTS = {
  enabled: true,
  cooldownSec: 600,
  maxConcurrent: 1,
  reportDir: '',
  maxRecentEvents: 12,
  promptTemplate: '',
  // 检修会话使用的模型，格式 "provider/model"（例如 "magpie/dumate/qwen38-flash"）。
  // 留空 = 沿用 DSH 当前默认模型；建议显式指定一个「已知可用」的模型，
  // 否则当默认模型本身就是故障根源（密钥失效、地址写错）时，检修会话会跟着一起失败。
  repairModel: '',
}

const DEFAULT_PROMPT_TEMPLATE = `你是 DSH 故障检修助手。一个对话刚刚因报错终止，请你定位根因，并做最小修复或给出人工处理步骤。

【故障事实】
- 来源会话：{{sessionId}}
- 工作目录：{{cwd}}
- 失败轮次：第 {{turn}} 轮（触发事件 {{event}}）
- 错误码：{{code}}
- 错误原文：{{message}}
- HTTP 状态：{{status}}
- 请求 ID：{{requestId}}
- 报告文件：{{reportFile}}

【最近事件（截断）】
{{recentEvents}}

【你要做什么】
1. 只读诊断：结合上面的故障事实和最近事件判断根因。需要更多信息时，可以查看 DSH 的配置与会话日志：
   - DSH_HOME（默认 ~/.dsh）下的 cordis.patch.yml、settings.yaml、profiles/<profile>/cordis.patch.yml、profiles/<profile>/package.json（列出已装插件）
   - 来源会话的历史记录（会话 ID 见上）。
2. 根因分类：provider 侧（AUTH / QUOTA / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT）、本地配置（默认模型、预设、插件配置、环境变量缺失）、插件或 MCP、上下文长度、其他。
3. 修复：只有当根因明确属于本地配置、且改动可回滚时才动手（例如修正失效的默认模型或预设 id、修正插件配置）；改前必须先备份原文件。其他情况只给建议，不要改文件。
4. 禁止：改动 DSH 安装目录和 node_modules；删除会话日志；输出任何密钥或令牌；执行破坏性命令（如删除目录、git reset --hard）。

【输出】
把最终报告写入文件：{{reportFile}}（覆盖写入 Markdown），并在回答里给出不超过 10 行的摘要，格式如下：
## 结论（一句话）
## 根因分类
## 证据（错误码、日志位置或配置片段）
## 已做修改（diff 或命令；没有则写“无”）
## 验证结果
## 下一步建议（不超过 3 条）`

const SKIP_EVENT_TYPES = new Set(['assistant/chunk'])

function stringify(value, max = 400) {
  let text
  try {
    text = JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function fill(template, vars) {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (whole, key) => (key in vars ? String(vars[key]) : whole))
}

/**
 * 解析配置项 repairModel（"provider/model"，模型 id 本身可以含斜杠，只按第一个斜杠切分）。
 * @param {unknown} value
 * @returns {{ provider: string, model: string } | undefined}
 */
function parseRepairModel(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  const cut = text.indexOf('/')
  if (cut <= 0 || cut === text.length - 1) return undefined
  return { provider: text.slice(0, cut), model: text.slice(cut + 1) }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [config]
 */
export function apply(ctx, config) {
  const opts = { ...DEFAULTS, ...(config ?? {}) }
  if (opts.enabled === false) return

  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  const reportDir = opts.reportDir || join(dshHome, 'error-repair')
  try {
    mkdirSync(reportDir, { recursive: true })
  } catch {
    // 报告目录不可写时后面会给出日志
  }
  const template = typeof opts.promptTemplate === 'string' && opts.promptTemplate.trim() !== ''
    ? opts.promptTemplate
    : DEFAULT_PROMPT_TEMPLATE
  const cooldownMs = Math.max(0, Number(opts.cooldownSec ?? DEFAULTS.cooldownSec)) * 1000
  const maxConcurrent = Math.max(1, Number(opts.maxConcurrent ?? DEFAULTS.maxConcurrent))
  const maxRecent = Math.max(1, Number(opts.maxRecentEvents ?? DEFAULTS.maxRecentEvents))

  /** 由本插件创建的检修会话；它们自身报错时不再触发（防止无限递归）。 */
  const repairSessions = new Set()
  /** 冷却表：`${sessionId}:${code}` -> 上次触发时间戳。 */
  const lastHandled = new Map()
  /** 每个会话最近的事件摘要，用于附在提示词里。 */
  const recent = new Map()
  let active = 0

  function log(message) {
    const line = `[${new Date().toISOString()}] ${message}`
    console.log(`[dsh-error-autofix] ${line}`)
    // 桌面宿主不落盘 stdout，这里同步写一份 plugin.log 方便排查。
    try {
      appendFileSync(join(reportDir, 'plugin.log'), `${line}\n`, 'utf8')
    } catch {
      // 报告目录不可写时忽略
    }
  }

  function record(sessionId, event) {
    if (!event || SKIP_EVENT_TYPES.has(event.type)) return
    let list = recent.get(sessionId)
    if (list === undefined) {
      if (recent.size >= 80) recent.delete(recent.keys().next().value)
      list = []
      recent.set(sessionId, list)
    }
    list.push(`#${event.seq ?? '?'} ${event.type} ${stringify(event.data, 300)}`)
    while (list.length > maxRecent) list.shift()
  }

  async function handleFailure(session, event, reason) {
    const failure = reason && typeof reason.error === 'object' && reason.error !== null
      ? reason.error
      : { code: 'UNKNOWN', message: String(reason?.error ?? '未知错误') }
    const code = typeof failure.code === 'string' ? failure.code : 'UNKNOWN'
    const sourceId = session.id
    const dedupeKey = `${sourceId}:${code}`
    const now = Date.now()

    const last = lastHandled.get(dedupeKey)
    if (last !== undefined && now - last < cooldownMs) {
      log(`跳过 ${dedupeKey}：冷却中`)
      return
    }
    if (active >= maxConcurrent) {
      log(`跳过 ${dedupeKey}：已有 ${active} 个检修会话在运行`)
      return
    }

    const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
    if (controller === undefined || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      log('跳过：未找到 sessionController 服务（本插件需要在 Web/Desktop 宿主 profile 中启用）')
      return
    }

    lastHandled.set(dedupeKey, now)
    active += 1
    let createdSession = false
    try {
      const cwd = typeof session.header?.cwd === 'string' && session.header.cwd !== ''
        ? session.header.cwd
        : process.cwd()
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
      await mkdir(reportDir, { recursive: true })
      const reportFile = join(reportDir, `${sourceId}-${stamp}.md`)
      const facts = {
        sessionId: sourceId,
        cwd,
        event: event.type,
        turn: event.data?.turn ?? '?',
        code,
        message: oneLine(failure.message ?? failure.reason ?? '(无原文)').slice(0, 800),
        status: failure.status ?? '无',
        requestId: failure.requestId ?? '无',
        reportFile,
      }
      const prompt = fill(template, {
        ...facts,
        recentEvents: (recent.get(sourceId) ?? []).join('\n') || '(无)',
      })

      const created = await controller.create({ cwd })
      const repairId = created?.sessionId
      if (typeof repairId !== 'string' || repairId === '') {
        throw new Error('sessionController.create 未返回 sessionId')
      }
      repairSessions.add(repairId)
      createdSession = true

      // 新建会话默认沿用「当前默认模型」，而默认模型往往正是刚出错的那个；
      // 若配置了 repairModel（"provider/model"），先给检修会话显式切换模型。
      const repairModel = parseRepairModel(opts.repairModel)
      if (repairModel !== undefined && typeof controller.selectModel === 'function') {
        try {
          await controller.selectModel({ sessionId: repairId, ...repairModel })
          log(`检修会话模型已设为 ${repairModel.provider}/${repairModel.model}`)
        } catch (error) {
          log(`切换检修会话模型失败（${repairModel.provider}/${repairModel.model}），将沿用默认模型：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // 先落盘报告与历史，再发提示词：即使发送失败也留有记录。
      await writeFile(reportFile, [
        `<!-- 由 dsh-error-autofix 创建于 ${new Date(now).toISOString()} -->`,
        '# 自动检修任务',
        '',
        `- 来源会话：\`${sourceId}\``,
        `- 检修会话：\`${repairId}\``,
        `- 工作目录：\`${cwd}\``,
        `- 错误码：\`${code}\``,
        `- 错误原文：${facts.message}`,
        `- 触发事件：\`${event.type}\`（第 ${facts.turn} 轮）`,
        '',
        '## 发送给检修会话的提示词',
        '',
        '```text',
        prompt,
        '```',
        '',
      ].join('\n'), 'utf8')
      await appendFile(
        join(reportDir, 'history.jsonl'),
        `${JSON.stringify({
          time: new Date(now).toISOString(),
          sourceSessionId: sourceId,
          repairSessionId: repairId,
          code,
          message: facts.message,
          reportFile,
        })}\n`,
        'utf8',
      )

      // 第二个参数是 AbortSignal（caller cancellation）：桌面宿主暴露的 prompt(request, signal)
      // 会在内部自动构造消息来源（kind: 'user' + rpcId），不要自己传 source 对象。
      let receipt
      try {
        receipt = await controller.prompt({
          requestId: randomUUID(),
          sessionId: repairId,
          mode: 'queue',
          content: [{ type: 'text', text: prompt }],
        }, new AbortController().signal)
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)
        log(`发送检修提示词失败：${detail}`)
        try {
          await appendFile(reportFile, `\n## 提示词发送失败\n\n\`\`\`text\n${detail}\n\`\`\`\n`, 'utf8')
        } catch {
          // 忽略二次写入失败
        }
        return
      }
      if (!receipt || receipt.accepted !== true) {
        log(`检修会话未接受提示词：${stringify(receipt)}`)
        try {
          await appendFile(reportFile, `\n## 提示词发送失败\n\n回执：${stringify(receipt)}\n`, 'utf8')
        } catch {
          // 忽略二次写入失败
        }
        return
      }
      log(`已为 ${sourceId}（${code}）新建检修会话 ${repairId}；报告：${reportFile}`)
    } catch (error) {
      if (!createdSession) lastHandled.delete(dedupeKey)
      log(`触发失败：${error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error)}`)
    } finally {
      active -= 1
    }
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event) return
      record(session.id, event)
      if (event.type !== 'turn/end') return
      const reason = event.data && event.data.reason
      if (!reason || reason.kind !== 'error') return
      if (repairSessions.has(session.id)) return
      void handleFailure(session, event, reason)
    } catch (error) {
      log(`监听异常：${error instanceof Error ? error.message : String(error)}`)
    }
  })

  log(`已启用（冷却 ${Math.round(cooldownMs / 1000)}s，并发上限 ${maxConcurrent}，报告目录 ${reportDir}）`)
}
