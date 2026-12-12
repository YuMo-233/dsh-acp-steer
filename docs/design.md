# 设计

## 问题

ACP 的 `session/prompt` 是「一问一答」的：一个会话同时只允许一个在途请求。第二句在上一轮没结束时到达，`AcpSession.prompt()` 直接抛：

```
-32602 Invalid params: a prompt is already in flight for this session
```

这不是协议限制，是实现的选择——ACP 本身没有队列语义，排队是上层客户端自己做的。但对「主管给工人改方向」这个场景，任何一种排队都是错的：工人会在错误的路上一直做到收工。

于是这里有两个入口，做的是同一件事：

- **客户端能先问一句的，走扩展。** 握手时知道这个 Agent 支持转向，就可以在忙的时候直接问「这句能塞进正在跑的那一轮吗」，而不是发一条注定被拒或被排队的 prompt。答案只有三个词，客户端据此自己决定后续。
- **不能问的，走老路。** 客户端照旧发第二句 `session/prompt`，由本插件在传输层收下来当转向。

## 为什么只能顶替传输层

`dsh-acp` 的 `apply()` 里，能拦住一句话的位置只有四个，全是局部量：

```ts
const sessions = new Map()          // 会话表
const implementation = { ... }      // ACP handler 实现
const stream = config.stream ?? ndJsonStream(stdout, stdin)
const connection = app.connect(stream)
```

外部想拿到其中任何一个都没有路径：

- 它们不进 ctx，没有任何服务可以换、也没有事件可以挂；
- `AcpSession` 类没有导出，`prototype` 也改不了；
- 两个包都是 ESM，命名导出是不可变绑定，改不了 `createAcpAgentApp`。

唯一从外面递得进去的东西，是 `apply()` 的**参数**。而参数只有调用者能给。

所以本插件的做法是：**自己当调用者**。import 装在安装目录里的服务端模块，把一个包装过的 `stream` 递进去。官方代码一行没改，`config.stream` 这个入口本来就是它留给测试的。

## 状态机

传输层维护四张表：

| 表 | 键 | 值 | 作用 |
|---|---|---|---|
| `active` | sessionId | 在途请求 id 集合 | 判断「这个会话忙不忙」 |
| `owner` | 请求 id | sessionId | 出站响应回来时反查它属于谁 |
| `held` | sessionId | 被扣下的请求 id 列表 | 等这一轮结束时统一回掉 |
| `queued` | 请求 id | sessionId | 已该投但 Agent 还在收尾，等它安静再投 |
入站：

```
session/prompt?
  ├─ 否 → 放行
  └─ 是
      ├─ active 里该会话为空 → 记入 active/owner，放行（并挂上「没人接手就回错」的监视）
      ├─ 该会话正在被取消 → 扣下不下发，不放行
      └─ 否则 → 按官方规则准入内容 → 这一轮真的还在跑吗？
              ├─ 不在了 → 改成自己开一轮（steer 在没有运行轮次时会凭空造一个没人拥有的轮次）
              └─ 在 → agent.steer(msg)
                      ├─ 失败 → 立刻回 -32602/-32603，不放行
                      └─ 成功 → 记入 held，不放行（关键：不回响应）
```

出站：

```
有 id 且带 result/error?
  └─ 是 → 从 owner 取出 sessionId
          → 从该会话的 active 里删掉这个 id
          → active 空了？
              └─ 是 → held 里已转向的按同一个 stopReason 回掉；没投成的等 Agent 不再是 running 再投
                     并且：交出去 15 秒没人接手、Agent 说没在跑、且会话事件号也没动过 → 回 -32603，
                     同时把被它连累的 held 一并结清（已转向的回错，没投成的自己开一轮）
```

## 扩展这条路

扩展不改变上面那张状态机，而是在它前面多开一个入口：客户端不用“发一句试试看”，可以直接问。

```
initialize 的响应  ← 本插件补上 _meta.steering.supported = true（其余字段不动）

_session/steering { sessionId, prompt }
  ├─ 会话没 Agent               → failed
  ├─ 这一轮正在被取消           → promptRequired
  ├─ Agent 报没在跑任何一轮     → promptRequired
  ├─ 内容准入不过               → failed
  ├─ 准入完发现轮子没了         → promptRequired
  └─ agent.steer() 成功/抛错     → injected / failed
```

三个词的份量不一样，选错就是替客户端做了决定：

| `outcome` | 事实 | 客户端通常会怎么做 |
|---|---|---|
| `injected` | 文本已经进了这一轮的收件箱 | 认这条已投递，等该轮结束 |
| `promptRequired` | 没有可塞的轮次，这句话应该当普通 prompt 发 | 重发；走“转向”那条路时会先给这一轮 1.5 秒收尾宽限，有未闭合工具调用就继续等，否则结束这一轮再发 |
| `failed` | 这一句被拒了 | 同一条路上直接结束这一轮再发 |

所以 `promptRequired` 只在“确实没地方塞”时用，`failed` 只在真拒绝时用；拿它们做兜底，等于把「没塞进去」升级成「把这一轮干掉」。

`_session/steering` 不会被转给服务端。服务端没这个方法，转过去只能换回 `-32601`，而客户端会把“没这个方法”读成“这个 Agent 不支持转向”。

## 三个语义决定

### 忙 / 闲，而不是标记

不引入 `isSteer` 之类的字段。一个客户端发 `session/prompt` 时，想表达的无非「干活」或「改方向」，而这两者的区别恰好就是「现在有没有活干」。用时间判断，调用方不需要改任何代码。

### 挂起的请求不提前应答

ACP 的 `stopReason` 只有 `end_turn` / `max_tokens` / `max_turn_requests` / `refusal` / `cancelled`，没有「已转向」。如果转向一投递就回 `end_turn`，调用方会以为工人收工了，实际上还在跑。

所以被扣下的请求一直挂着，等真正结束的那一刻，带着那一轮的 `stopReason` 一起回。调用方原本的「prompt 返回 = 活干完了」契约因此完好无损。

### 内容准入照抄官方规则

转向要能被调用方当成普通 prompt 用，那收什么就必须和官方一致。否则同一句话「忙时发」和「闲时发」效果不同，而调用方是按同一套代码在发——这种不一致比不支持更难查。

所以准入规则从官方 `admitAcpPrompt` 复刻：

| 内容 | 处理 |
|---|---|
| `text` | 相邻文本块合成一个 text block |
| `resource_link` | 渲染成 `[resource_link name="..." uri="..."]`，与空闲路径同一格式 |
| `image` | 校验 mime 与规范 base64 → 存进附件库 → 产出 `{ type: 'image', attachment }` |
| `audio` / `resource` / 其他 | `-32602` 拒掉 |

图片要过两道门，和官方一致：一是连接级能力，官方在 `initialize` 里算一次 `supportsAcpImagePrompts`（附件库提供栅格格式 **且** 路由声明 `image` 输入）并告知客户端，插件没有这条连接信息可查，就在每次准入时直接检查附件库的 `imageLimits.mediaTypes`，不满足回 `inline image prompts were not advertised by this connection`；二是当前路由声明支持图片输入（`resolveModelInfo().inputModalities` 含 `image`）。所有校验都在写盘之前完成，所以被拒的 prompt 不会留下半条消息，也不会留下孤儿附件。

`admitAcpPrompt` 没有导出，这段只能复刻——升级 DSH 后第一件事就是把它和官方实现对齐。任何被拒的内容都明确回 `-32602`，不做「剥掉图片、把文字塞进去」：调用方以为图片发出去了、其实没发，比直接说不收更糟。

## 透了什么，为什么安全

入站只改写 `session/prompt` 的去向；`session/cancel` 和 `session/close` 只在本插件这边记一笔状态（已经取消 / 会话没了），然后照转；`_session/steering` 在本地应答；其余原样 enqueue。出站只动一处： `initialize` 的响应上补一句 `_meta`，其余全不动。所以：

- `session/request_permission`（权限请求回程）不受影响；
- `session/update`（流式进度）逐条原样过；
- `session/cancel` 还是直接到服务端，转向不拦取消。

本插件自己会回帧的只有四种情况，都是「不转给服务端也比转了好」的：行不可解析 → `-32700`；行不是 JSON-RPC 对象 → `-32600`；同一个请求 id 重复出现 → `-32600`（先回错，原来那个照跑，客户端才分得开）；客户端的 `_session/steering` 扩展调用。

## 边界

- **不是打断。** `steer()` 的语义是「下一个步边界消费」，正在跑的那次工具调用会跑完。要立即停用 `session/cancel`。
- **已经递进去的话撤不回来。** `steer()` 成功即进了 inbox，没有撤回接口；`cancel` 只保证立刻透传，且取消之后到的 prompt 会变成新一轮。
- **一轮里的多次转向按到达顺序消费。** `held` 只负责记账，顺序由 Agent 的 inbox 决定。
- **并发会话互不干扰。** 四张表（外加 `parkedIds`、`cancelling` 两个集合）要么按 sessionId、要么按请求 id 分键，同一个会话的账只被这个会话的帧触碰。
- **图片字节不归传输层管。** 传输层只把内容原样交给 `steer()`（它等价于 `send(input, "next-step", true)`，与 `followup` 同一条通道）。存入的附件对象与空闲路径的字节级一致；模型能否真“看见”步中途的图片，取决于上游对这类消息的处理。
