/**
 * dsh-onebot-notify
 *
 * DSH plugin: 通过 OneBot v11 HTTP 接口把 DSH 的任务状态**单向**推送到 QQ。
 *
 * ## 事件模型（来自 @deepseek-ai/dsh-session）
 *
 * - turn/end + reason.kind === 'completed' → 任务完成
 * - turn/end + reason.kind === 'error'     → 任务出错（附错误摘要）
 * - turn/end + reason.kind === 'blocked'   → 正在等你指示
 * - turn/end + reason.kind === 'max-tokens'→ 输出被截断（可选，默认不推）
 * - turn/end + reason.kind === 'aborted'   → 用户主动取消（默认不推）
 *
 * 单向：只发送，不监听 QQ 侧回复，不提供交互按钮。
 *
 * ## 投递
 *
 * OneBot v11 HTTP: POST {endpoint}/send_private_msg  或  /send_group_msg
 *   body: { user_id | group_id, message: [{ type: 'text', data: { text } }] }
 *   header: Authorization: Bearer <accessToken>（可选）
 *
 * 失败重试：单次通知最多 4 轮，退避 0.5s / 1.5s / 4s，全部失败只记日志。
 *
 * ## 节流
 *
 * 同一会话的 completed / blocked 在 throttleMs 内重复触发会被跳过。
 * error 永不节流。
 *
 * ## 静音规则（默认开启，可配）
 *
 * 1. 子代理会话：会话 header 带 origin === 'subagent' 或 delegationDepth > 0
 *    时整轮静音。子代理的 turn/end 不是用户在等的事。
 * 2. goal 自动续跑：本轮 turn/end 时该会话还有 phase === 'active' 的 goal，
 *    说明系统马上会自动开下一轮，用户不需要被打断。
 *    判定方式：扫描会话事件流里最后一条 goal/change，看 phase 是否仍为 active。
 */

const DEFAULT_ENDPOINT = 'http://127.0.0.1:3000'
const DEFAULT_THROTTLE_MS = 60_000
const REQUEST_TIMEOUT_MS = 10_000
const RETRY_DELAYS_MS = [500, 1500, 4000]
const MAX_TEXT_CHARS = 800

/** 稳定 cordis 插件名。 */
export const name = 'dsh-onebot-notify'

/** 只依赖会话事件总线，不需要 webServer / tools。 */
export const inject = []

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/**
 * 运行时配置（cordis 会在 apply 前按 Config 校验并填入默认值）。
 * 手写 standard-schema 而不是依赖 schemastery：本插件不 import 任何第三方包，
 * 保证 link: 安装时无需额外依赖解析。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-onebot-notify',
    validate(input) {
      const value = input && typeof input === 'object' ? input : {}
      const errors = []
      const out = {}

      const endpoint = value.endpoint === undefined ? DEFAULT_ENDPOINT : value.endpoint
      if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint)) {
        errors.push({ message: 'endpoint 必须是 http(s) URL' })
      } else {
        out.endpoint = endpoint.replace(/\/+$/, '')
      }

      out.accessToken = typeof value.accessToken === 'string' ? value.accessToken : ''

      const targets = Array.isArray(value.targets) && value.targets.length > 0
        ? value.targets
        : []
      const normalized = []
      for (const t of targets) {
        if (!t || typeof t !== 'object') continue
        const type = t.type === 'group' ? 'group' : 'private'
        const id = typeof t.id === 'number' ? t.id : Number(t.id)
        if (!Number.isFinite(id) || id <= 0) continue
        normalized.push({ type, id })
      }
      if (normalized.length === 0) errors.push({ message: 'targets 至少要有一个有效的 private/group 目标' })
      out.targets = normalized

      const notifyOn = Array.isArray(value.notifyOn) && value.notifyOn.length > 0
        ? value.notifyOn
        : ['completed', 'error', 'blocked']
      out.notifyOn = notifyOn.filter((k) => typeof k === 'string')

      out.throttleMs = Number.isFinite(value.throttleMs) && value.throttleMs >= 0
        ? Math.floor(value.throttleMs)
        : DEFAULT_THROTTLE_MS

      out.titlePrefix = typeof value.titlePrefix === 'string' ? value.titlePrefix : '[DSH]'
      out.muteSubagents = value.muteSubagents !== false
      out.muteActiveGoal = value.muteActiveGoal !== false
      out.debug = value.debug === true

      if (errors.length > 0) return { issues: errors }
      return { value: out }
    },
  },
}

// ---------------------------------------------------------------------------
// 会话标题 / 文案
// ---------------------------------------------------------------------------

/**
 * 取会话标题：优先最后一条 session/title，其次首条用户消息，最后退回会话 id。
 * @param {any} session
 * @returns {string|undefined}
 */
function sessionLabel(session) {
  try {
    if (session && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents()
      if (Array.isArray(events)) {
        const titles = events.filter(
          (e) => e && e.type === 'session/title' && e.data && typeof e.data.title === 'string' && e.data.title,
        )
        const last = titles[titles.length - 1]
        if (last) return last.data.title
        const user = events.find((e) => e && e.type === 'user/message')
        const text = user?.data?.content ?? user?.data?.message
        if (typeof text === 'string' && text.trim()) {
          const oneLine = text.replace(/\s+/g, ' ').trim()
          return oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine
        }
      }
    }
  } catch {
    /* 保持回退 */
  }
  return session?.id ? '会话 ' + String(session.id).slice(0, 8) : undefined
}

/** 从 error reason 里提取一行可读摘要。 */
function errorDetail(reason) {
  const err = reason?.error
  if (!err) return '任务执行失败'
  if (typeof err === 'string') return err
  const message = typeof err.message === 'string' ? err.message : ''
  const code = typeof err.code === 'string' ? err.code : ''
  const oneLine = message.replace(/\s+/g, ' ').trim()
  if (oneLine && code && code !== 'UNKNOWN') return oneLine + ' (' + code + ')'
  if (oneLine) return oneLine
  return code && code !== 'UNKNOWN' ? code : '任务执行失败'
}

/**
 * 判断会话是否是子代理会话。
 *
 * 依据会话 header（由 dsh-session 维护的不可变存储元数据）：
 * - origin === 'subagent'：创建时明确标记为子代理子会话
 * - delegationDepth > 0：委派深度大于 0
 * 两者任一命中即静音。
 *
 * @param {any} session
 * @returns {boolean}
 */
function isSubagentSession(session) {
  try {
    const header = session?.header
    if (!header) return false
    if (header.origin === 'subagent') return true
    if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return true
  } catch {
    /* 读不到 header 就当普通会话 */
  }
  return false
}

/**
 * 判断会话此刻是否还有一个 active 的 goal（系统会自动续跑下一轮）。
 *
 * 直接扫会话事件流里最后一条 goal/change，取其 goal.phase：
 * - 'active'   → 自动续跑待发生 → 静音
 * - 'paused' / 'blocked' / 'complete' → 真的停下来了 → 正常通知
 * - operation === 'clear' 或无 goal/change → 没有 goal → 正常通知
 *
 * 不 import dsh-goal，避免 link 安装时的依赖解析问题；
 * goal/change 是公开的会话事件，字段稳定。
 *
 * @param {any} session
 * @returns {boolean}
 */
function hasActiveGoal(session) {
  try {
    if (!session || typeof session.snapshotEvents !== 'function') return false
    const events = session.snapshotEvents()
    if (!Array.isArray(events)) return false
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const e = events[i]
      if (!e || e.type !== 'goal/change') continue
      const data = e.data
      if (!data) return false
      // clear 墓碑：当前没有 goal
      if (data.operation === 'clear') return false
      return data.goal?.phase === 'active'
    }
  } catch {
    /* 判定失败时按“没有 goal”处理，宁可多推一条也不漏推 */
  }
  return false
}

/** 截断过长正文，避免 QQ 侧被折叠。 */
function clip(text) {
  const s = String(text ?? '')
  return s.length > MAX_TEXT_CHARS ? s.slice(0, MAX_TEXT_CHARS) + '…' : s
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === 'function') t.unref()
  })
}

// ---------------------------------------------------------------------------
// OneBot 投递
// ---------------------------------------------------------------------------

/** 带超时的 POST；把 OneBot 的 retcode 也纳入成功判定。 */
async function postJson(url, headers, body) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  if (typeof timer.unref === 'function') timer.unref()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) return { ok: false, detail: 'HTTP ' + res.status + ' ' + text.slice(0, 200) }
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, detail: 'non-JSON response: ' + text.slice(0, 200) }
    }
    if (parsed && typeof parsed.retcode === 'number' && parsed.retcode !== 0) {
      return { ok: false, detail: 'retcode ' + parsed.retcode + ' ' + (parsed.wording ?? parsed.message ?? '') }
    }
    return { ok: true }
  } catch (error) {
    const msg = error?.name === 'AbortError'
      ? 'timeout after ' + REQUEST_TIMEOUT_MS + 'ms'
      : String(error?.message ?? error)
    return { ok: false, detail: msg }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 发送一条 OneBot v11 HTTP 消息，带重试。
 * @returns {Promise<{ok: boolean, attempts: number, detail?: string}>}
 */
async function sendOneBot(config, text) {
  const headers = { 'Content-Type': 'application/json' }
  if (config.accessToken) headers.Authorization = 'Bearer ' + config.accessToken

  let attempts = 0
  let lastDetail = ''
  for (let i = 0; i <= RETRY_DELAYS_MS.length; i += 1) {
    if (i > 0) await sleep(RETRY_DELAYS_MS[i - 1])
    attempts += 1

    let allOk = true
    for (const target of config.targets) {
      const action = target.type === 'group' ? '/send_group_msg' : '/send_private_msg'
      const body = target.type === 'group'
        ? { group_id: target.id, message: [{ type: 'text', data: { text } }] }
        : { user_id: target.id, message: [{ type: 'text', data: { text } }] }
      const result = await postJson(config.endpoint + action, headers, body)
      if (!result.ok) {
        allOk = false
        lastDetail = result.detail ?? ''
      }
    }
    if (allOk) return { ok: true, attempts }
  }
  return { ok: false, attempts, detail: lastDetail }
}

// ---------------------------------------------------------------------------
// 插件主体
// ---------------------------------------------------------------------------

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const lastSent = new Map() // 'sessionId:kind' -> timestamp

  const debug = (...args) => {
    if (config.debug) console.info('[dsh-onebot-notify:debug]', ...args)
  }

  console.info(
    '[dsh-onebot-notify] ready → ' + config.endpoint +
    ' targets=' + config.targets.map((t) => t.type + ':' + t.id).join(',') +
    ' notifyOn=' + config.notifyOn.join('/') +
    ' muteSubagents=' + config.muteSubagents +
    ' muteActiveGoal=' + config.muteActiveGoal,
  )

  /** 组装并投递一条通知。 */
  async function notify(kind, title, body) {
    const text = config.titlePrefix ? config.titlePrefix + ' ' + title + '\n' + body : title + '\n' + body
    const res = await sendOneBot(config, clip(text))
    if (res.ok) {
      debug('sent', kind, 'attempts=' + res.attempts)
    } else {
      console.warn(
        '[dsh-onebot-notify] send failed after ' + res.attempts + ' attempt(s): ' + (res.detail ?? 'unknown'),
      )
    }
    return res
  }

  ctx.on('session/event', async (session, event) => {
    if (!event || typeof event.type !== 'string') return
    if (event.type !== 'turn/end') return

    const reason = event.data?.reason
    const kind = reason?.kind
    if (!kind || !config.notifyOn.includes(kind)) return

    const sessionId = session?.id ?? '?'

    // 静音 1：子代理会话（它的 turn/end 不是用户在等的事）
    if (config.muteSubagents && isSubagentSession(session)) {
      debug('muted subagent session', sessionId)
      return
    }

    // 静音 2：goal 仍 active → 系统会自动续跑下一轮，别打断用户
    if (config.muteActiveGoal && hasActiveGoal(session)) {
      debug('muted active-goal turn', sessionId, kind)
      return
    }

    const label = sessionLabel(session) ?? 'DSH'

    // 节流：completed / blocked 在同一会话内按窗口去重；error 永不节流。
    if (kind === 'completed' || kind === 'blocked') {
      const key = sessionId + ':' + kind
      const now = Date.now()
      const last = lastSent.get(key) ?? 0
      if (now - last < config.throttleMs) {
        debug('throttled', kind, sessionId)
        return
      }
      lastSent.set(key, now)
      if (lastSent.size > 500) {
        for (const k of Array.from(lastSent.keys()).slice(0, 250)) lastSent.delete(k)
      }
    }

    switch (kind) {
      case 'completed':
        await notify('completed', '任务完成', label + ' —— DSH 任务已完成')
        break
      case 'error':
        await notify('error', '任务出错', label + ' —— ' + errorDetail(reason))
        break
      case 'blocked':
        await notify('blocked', '需要你的输入', label + ' —— DSH 正在等你指示')
        break
      case 'max-tokens':
        await notify('max-tokens', '输出被截断', label + ' —— 达到输出上限，任务可能未完成')
        break
      case 'aborted':
        await notify('aborted', '任务已取消', label + ' —— 本轮已中止')
        break
      default:
        break
    }
  })
}

/**
 * 把原始配置收敛成完整运行时配置。
 * 正常情况下 cordis 已按 Config 校验过；这里再兜一层，便于直接调用 apply 的测试。
 */
function resolveConfig(input) {
  const value = input && typeof input === 'object' ? input : {}
  const rawTargets = Array.isArray(value.targets) && value.targets.length > 0
    ? value.targets
    : []
  return {
    endpoint: typeof value.endpoint === 'string' && /^https?:\/\//i.test(value.endpoint)
      ? value.endpoint.replace(/\/+$/, '')
      : DEFAULT_ENDPOINT,
    accessToken: typeof value.accessToken === 'string' ? value.accessToken : '',
    targets: rawTargets
      .map((t) => ({
        type: t?.type === 'group' ? 'group' : 'private',
        id: typeof t?.id === 'number' ? t.id : Number(t?.id),
      }))
      .filter((t) => Number.isFinite(t.id) && t.id > 0),
    notifyOn: Array.isArray(value.notifyOn) && value.notifyOn.length > 0
      ? value.notifyOn
      : ['completed', 'error', 'blocked'],
    throttleMs: Number.isFinite(value.throttleMs) && value.throttleMs >= 0
      ? Math.floor(value.throttleMs)
      : DEFAULT_THROTTLE_MS,
    titlePrefix: typeof value.titlePrefix === 'string' ? value.titlePrefix : '[DSH]',
    muteSubagents: value.muteSubagents !== false,
    muteActiveGoal: value.muteActiveGoal !== false,
    debug: value.debug === true,
  }
}
