# dsh-onebot-notify

DSH 插件：把 DSH 的任务状态通过 **OneBot v11 HTTP** 单向推送到 QQ。

> 单向：只发送通知，不读取 QQ 侧回复，不提供交互按钮（授权/提问仍走 GUI 或 win-toast）。

## 通知场景

| 场景 | 事件 | 标题 | 正文 | 默认 |
|---|---|---|---|---|
| 任务完成 | `turn/end` `reason.kind=completed` | 任务完成 | `<会话标题> —— DSH 任务已完成` | ✅ |
| 任务出错 | `turn/end` `reason.kind=error` | 任务出错 | `<会话标题> —— <错误摘要>` | ✅ |
| 等你指示 | `turn/end` `reason.kind=blocked` | 需要你的输入 | `<会话标题> —— DSH 正在等你指示` | ✅ |
| 输出截断 | `turn/end` `reason.kind=max-tokens` | 输出被截断 | `<会话标题> —— 达到输出上限` | ❌ |
| 任务取消 | `turn/end` `reason.kind=aborted` | 任务已取消 | `<会话标题> —— 本轮已中止` | ❌ |

## 安装

```bash
dsh plugin --profile web add dsh-onebot-notify
```

装完重启 DSH 生效。卸载：

```bash
dsh plugin --profile web remove dsh-onebot-notify
```

## 静音规则

两类 turn/end 默认**不推送**（可用配置关闭）：

| 规则 | 判定 | 理由 |
|---|---|---|
| `muteSubagents` | 会话 `header.origin === 'subagent'` 或 `header.delegationDepth > 0` | 子代理的结束不是用户在等的事 |
| `muteActiveGoal` | 会话事件流最后一条 `goal/change` 的 `goal.phase === 'active'` | 系统马上会自动续跑下一轮，不该打断用户 |

`muteActiveGoal` 只在 goal **仍然 active** 时静音。goal 变成 `complete` / `blocked` / `paused`，或被 `clear` 掉时，那一轮正常推送——因为那是真正停下来了。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖这一行的 config：

```yaml
- id: onebot-notify
  config:
    endpoint: http://127.0.0.1:3000
    accessToken: <your-onebot-access-token>
    targets:
      - { type: private, id: <your-qq-id> }
    notifyOn: [completed, error, blocked]
    throttleMs: 60000
    titlePrefix: '[DSH]'
    muteSubagents: true
    muteActiveGoal: true
    debug: false
```

| 字段 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `endpoint` | string | `http://127.0.0.1:3000` | OneBot v11 HTTP 基址（不带末尾斜杠） |
| `accessToken` | string | `''` | 作为 `Authorization: Bearer <token>` 发送 |
| `targets` | array | 必填（无默认） | 每条目标发一次；`type` 为 `private` 或 `group` |
| `notifyOn` | string[] | `[completed,error,blocked]` | 订阅的 `turn/end` reason kind |
| `throttleMs` | number | `60000` | 同会话 completed/blocked 去重窗口；`0` 关闭 |
| `titlePrefix` | string | `'[DSH]'` | 消息前缀，`''` 表示不加 |
| `muteSubagents` | boolean | `true` | 子代理会话整轮静音 |
| `muteActiveGoal` | boolean | `true` | goal 仍 active（会自动续跑）时静音 |
| `debug` | boolean | `false` | 打印每条成功投递与被静音的轮次 |

## 投递细节

- 请求：`POST {endpoint}/send_private_msg` 或 `/send_group_msg`
- 正文：`{ user_id|group_id, message: [{ type: 'text', data: { text } }] }`
- 成功判定：HTTP 2xx **且** JSON `retcode === 0`（OneBot v11 失败也回 200）
- 超时：单次 10s；失败重试 3 轮（退避 0.5s / 1.5s / 4s），全部失败只记 `console.warn`
- 正文超过 800 字符会截断

## 与 dsh-wintoast 的关系

两者互补，可同时启用：

- `dsh-wintoast`：本机 Windows 原生通知，且能把授权/提问做成**可点击按钮**
- `dsh-onebot-notify`：人不在电脑前时的 QQ 提醒，**只读**

## 环境要求

- DSH `>= 0.2.1-rc.3`（web profile，cordis 插件）
- 一个可访问的 OneBot v11 HTTP 实现（LLOneBot / NapCat / Lagrange / SnowLuma 等）
- 零第三方依赖（只用 Node 内置 `fetch`）

## 许可证

MIT。
