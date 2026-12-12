# dsh-acp-steer

[![CI](https://github.com/YuMo-233/dsh-acp-steer/actions/workflows/node.js.yml/badge.svg)](https://github.com/YuMo-233/dsh-acp-steer/actions/workflows/node.js.yml)
[![License](https://img.shields.io/github/license/YuMo-233/dsh-acp-steer)](LICENSE)
![Node](https://img.shields.io/badge/node-%3E%3D24.9-blue?logo=node.js&logoColor=white)
![dsh](https://img.shields.io/badge/dsh-%3E%3D0.2.2--rc.5%20%3C0.3-blue)

**主管想改方向，工人却在错路上做完了全部活。**

ACP 一个会话同时只认一句 prompt。第二句在上一轮没跑完时到达，官方实现当场拒绝：

```
Invalid params: a prompt is already in flight for this session
```

于是改方向只剩取消重来一条路——已经跑完的活全部作废。dsh-acp-steer 换掉这层传输：**忙的时候把话递进去当转向，闲的时候照常开新一轮。**
调用方的「prompt 返回 = 活干完了」契约不变。

两条入口，按客户端能力自动选：客户端认识 ACP 的转向扩展（`_session/steering`）时走扩展，一问一答，立刻能知道递没递进去；不认识（或者不愿意用）时退回老路，把忙时到达的第二句 prompt 收下来当转向。两条路都不改调用方的契约。

> 只在 ACP 跑起来的 profile 里生效。装进 desktop / web 这类 profile 不会有任何行为，启动时会多出一行 `dsh: warning: 1 entry did not activate` 和一行 `acp-steer (dsh-acp-steer): pending (waiting for service: acpAppStartup)`。两行都可以忽略，那个 `pending` 是常驻状态，不会自己消失。另外 `patch: entry "acp" not found` 不在这里——它只在 `--dump-config` 的 stderr 里出现，前缀是 `dsh: [dsh-acp-steer]`。

## 安装

已经装过 `@deepseek-ai/dsh` CLI 的话，把 `npx @deepseek-ai/dsh` 换成 `dsh` 即可。另外 `plugin` 子命令底层调的是 pnpm，PATH 里得有它，缺了会直接 `pnpm was not found` 并退出 127。

```sh
npx @deepseek-ai/dsh plugin --profile acp add github:YuMo-233/dsh-acp-steer
```

桌面版插件管理界面管的是桌面自己的 `desktop` profile，那个 profile 不走 ACP，装上去不会有行为。你的 ACP profile 请用上面的命令装。

装完**重启 DSH，并让 ACP 客户端重新连一次**。这两步之前，表现和没装完全一样（patch 是启动时合成的，`plugin add` 只装了包、改了 `package.json`）。

验收动作两个，任选：

1. `dsh --profile acp --dump-config`，看到 `- id: acp` 后面带 `disabled: true`，并且存在一条 `- id: acp-steer`。
2. 更直接：主管在工人干活途中发第二句话，不再收到 `-32602`。

<details>
<summary>没有 git，或者连不上 GitHub？</summary>

改走 tarball，pnpm 直接下载解压，不需要 git 二进制：

```sh
npx @deepseek-ai/dsh plugin --profile acp add https://github.com/YuMo-233/dsh-acp-steer/archive/refs/tags/v0.2.0.tar.gz
```

注意这把版本钉死在 URL 里。升级时把 `v0.2.0` 换成新 tag 重新装一次。

机器装了企业证书或 SSL 拦截、pnpm 直接下载报 `UNABLE_TO_VERIFY_LEAF_SIGNATURE` 时（设 `npm_config_strict_ssl=false` 也过不去），先手动下再本地装：

```sh
curl -sSLk -o dsh-acp-steer.tar.gz https://github.com/YuMo-233/dsh-acp-steer/archive/refs/tags/v0.2.0.tar.gz
npx @deepseek-ai/dsh plugin --profile acp add ./dsh-acp-steer.tar.gz
```

</details>

<details>
<summary>要改这个插件的源码？</summary>

```sh
git clone https://github.com/YuMo-233/dsh-acp-steer.git
cd dsh-acp-steer
npx @deepseek-ai/dsh plugin --profile acp add .
```

pnpm 建软链，改代码重启 DSH 即生效。`package.json` 和 `bundles` 不用手改——插件包自带 `dsh.bundle.patch`，装包时自动登记。`cordis.patch.yml` 只在一种情况下需要动：你以前给 `acp` 行配过 provider/model，那就得把它挪到 `acp-steer` 上，见下一节。

</details>

### 原来的 provider / model 配置要挪个位置

本插件按「关掉官方 `acp` 行 + 插入 `acp-steer` 行」的方式接管，因为 patch 只能追加、不能改名也不能覆盖。所以 profile 的 `cordis.patch.yml` 里如果给 `acp` 配过东西，要挪到新 id 上：

```yaml
# 之前
- id: acp
  config:
    provider: some-gateway
    model: some-model

# 之后
- id: acp-steer
  config:
    provider: some-gateway
    model: some-model
```

没配过的不用动——bundle 自带与官方 `acp` 行一致的默认值。

**忘了挪不会报错，只会静默换路由。** 留在旧 `acp` 行上的配置不会生效（那行已经被关掉了），而插件自己的默认值是 `deepseek-official / deepseek-v4-flash`：ACP 照常启动、`initialize` 照常返回，但回答问题的模型换了；机器上没有官方凭据时会变成每次 prompt 都鉴权失败。插件启动时会往 stderr 打一行提示，看到 `mounting with the stock default route` 就说明正在跑默认路由。

另外两件事别做：把 `acp` 行重新 `disabled: false`（两个服务抢同一对 stdio，一条请求回两份响应），或者自己再 insert 一个 `acp-steer`（同 id 插两次不报错，实际哪条生效不确定）。

## 它解决什么

主管给工人发话，工人应该立刻知道，而不是等这一轮干完才读。

| | 官方 ACP | dsh-acp-steer |
|---|---|---|
| 第二句 prompt | `-32602` 拒绝 | 接受，作为转向交给运行中的那一轮 |
| 改方向 | 只能取消重来，已完成的活作废 | 工人在下一个步边界就地改道 |
| 主管发完话 | 拿不到结果，也不知道工人收到没有 | 请求挂起到该轮真正结束，带着 `stopReason` 返回 |
| 排队 | 第二句要等第一轮跑完才被看到 | 没有队列，即时生效 |
| 第二句能带什么 | 文本、资源链接、图片 | 同左，规则完全一致 |

## 怎么判断

只看一件事：这个会话现在有没有一轮在跑。

| 到达时 | 处理 | 客户端看到 |
|---|---|---|
| 空闲 | 照常转发，开新一轮 | 正常结果 |
| 有一轮在跑 | 转成转向投给活的 Agent，请求挂起 | 该轮结束时返回同一个 `stopReason` |

没有 `isSteer` 之类的标记协议——时间本身就表达了意图，和人在终端里插话一样。

## 客户端怎么问

认识转向扩展的客户端不会去碰“第二句 prompt”这个死角，它直接问：这一句能不能塞进正在跑的那一轮。

握手时本插件会在 `initialize` 结果的 `_meta` 里加一句宣告（其余字段一字不改）：

```json
{ "_meta": { "steering": { "supported": true } } }
```

看到这句宣告，客户端就可以在有一轮在跑时改调扩展：

```json
{ "jsonrpc": "2.0", "id": 7, "method": "_session/steering",
  "params": { "sessionId": "s-1", "prompt": [{ "type": "text", "text": "改方向" }] } }
```

答案只有三个词，客户端据此决定下一步：

| `outcome` | 含义 | 客户端该做什么 |
|---|---|---|
| `injected` | 话已经在那一条正在跑的轮次里了 | 收工，等该轮结束 |
| `promptRequired` | 现在没有可以塞的轮次（空闲，或者那一轮正在被取消） | 当成普通 prompt 发出去 |
| `failed` | 这一句被拒了（内容不合规、Agent 不收、会话已经没了） | 内容还在自己手里，自己决定重试还是告诉用户 |

`_session/steering` 由本插件自己应答，不会转给服务端——服务端没这个方法，转过去只会拿到 `-32601`，客户端就会以为这个 Agent 不支持转向。

## 实现

只做一件事：**顶替传输层**。

```js
// 官方那一行原样挂载，只是换掉 stream
const stream = config.stream ?? ndJsonStream(stdout, stdin)
```

`config.stream` 是官方留给测试注入的参数。本插件 import 装在安装目录里的服务端模块，把包好的 `stream` 递给它，其余原封不动。

入站只决定 `session/prompt` 去哪：

- 该会话无在途请求 → 放行，记下 id
- 该会话有在途请求 → 按官方同一套规则准入内容、`agent.steer(...)`、扣下这个 id
- 在途请求的响应出站、该会话清空 → 把扣下的 id 全部按同一个 `stopReason` 回掉

`session/cancel` 和 `session/close` 只在本插件这边记一笔（已经取消 / 会话没了），然后原样转给服务端；权限请求、session 更新、进度通知全部一帧不改。出站方向只动一处：`initialize` 的结果上补一句转向宣告。至于本插件自己回的帧，只限于四种不走服务端更划算的情况：行不可解析 `-32700`、行不是 JSON-RPC 对象 `-32600`、同一请求 id 重复出现 `-32600`、客户端的 `_session/steering` 扩展调用。

内容准入的规则是从官方 `admitAcpPrompt` 复刻的：文本和 `resource_link` 直接收，内联图片按 `image/png|jpeg|webp|gif` 加规范 base64 校验后写进附件库，音频和内嵌 `resource` 拒掉。那个函数官方没导出，所以只能复刻——这是本项目唯一一处照抄上游逻辑的地方，升级 DSH 时要跟着核对。

## 为什么必须是一个插件

因为要拦的那个位置，只有插件的装载代码够得着。

官方 `apply()` 里有四样东西：

```ts
const sessions = new Map()          // 会话表
const implementation = { ... }      // ACP handler 实现
const stream = config.stream ?? ndJsonStream(...)
const connection = app.connect(stream)
```

全部是函数内的局部量，一个都不进 ctx。所以任何「等插件挂好再去改它」的思路都找不到目标：没有服务可以换，没有事件可以挂，类也没导出。

唯一从外面递得进去的，是 `apply()` 的**参数**。而参数只有调用者能给。

本插件的做法就是自己当调用者：import 装在安装目录里的服务端模块，把一个包装过的 `stream` 递进去。官方代码一行没改——`config.stream` 这个入口本来就是它留给测试的。

这是本插件唯一跟装载顺序耦合的地方：它必须能拿到 `acpAppStartup` 这个服务，所以 `inject` 里写着它，不能提前跑。

## 能力边界

- **转向收什么，和官方 prompt 完全一致。** 文本、`resource_link`、内联图片都收；音频和内嵌 `resource` 跟官方一样拒掉。图片除了要求当前模型路由声明支持图片输入，还要过官方在 `initialize` 时就告知客户端的连接级能力：附件库不提供栅格格式时，客户端拿到的就是 `image: false`，那么忙时插也照样拒——同一个东西忙时闲时必须一个结果。任何被拒的内容都会明确回 `-32602`，而不是被悄悄剥掉——调用方以为发出去了、其实没发，比直接说不收更糟。
- **图片能不能被模型「看见」，取决于上游。** 图片会按官方同一套规则存进附件库，字节与空闲路径存入的完全相同，再以常规附件块交给模型。但实测有上游只给“步中途插入”的图片返回一片空白，同一张图放到空闲时发就正常——这层在模型服务那一侧，插件绕不过去。要确保图片真的被识别，就在没有一轮在跑时把它发进 prompt。
- **不是打断。** 转向在下一个步边界被消费，正在跑的那次工具调用照样跑完。要立即停，用 ACP 原生的 `session/cancel`。
- **已经递进去的话撤不回来。** `agent.steer()` 成功即进了这一轮的收件箱，没有撤回接口；再发 `cancel` 只是让它别再继续。能保证的是 `cancel` 立刻透传，以及取消之后到的 prompt 走新一轮而不是塞进正在死的那一轮。
- **挂起的请求要等到该轮真的结束。** ACP 的 `stopReason` 只有 `end_turn` / `max_tokens` / `max_turn_requests` / `refusal` / `cancelled` 几个值，没有「已转向」这一项，所以不能提前应答。
- **取消之后、紧接着发的新一句，会等 Agent 真的不再是 running 才投出去。** 否则新一句可能落在正在收尾的那一轮里，既没被转向也没开成新一轮，客户端就只能一直转圈。最多等 2 秒，到点照样投。
- **交出去却没人接手的 prompt，15 秒后会得到一个 `-32603`，而不是永久挂起。** 判定依据是 Agent 自己报的状态加它自己的事件日志：请求没应答、Agent 说它没在跑任何一轮、而这一步里会话一条事件都没追加过——那才是丢。只要会话动过（比如根轮已经 idle、子代理还在干活，官方自己就是等到这时候才回话），就继续等，不判丢。给个错误让客户端可以重试，比让人盯着转圈好；而把真跑着的当成丢了，代价是同一件事做两遍。
- **客户端不认识这个扩展时，行为跟没装完全一样。** 宣告只是一句话，客户端不看就不用；它照旧发第二句 prompt，本插件照旧收下来当转向。两条路的准入规则和投递方式完全同一套代码，不存在「扩展更高级」的分叉。
三件事不归这个插件管，但会找上来，先写在这里：`session/load` / `session/fork` / `session/set_mode` 这些方法官方 bridge 本来就没实现，一律 `-32601`；**同进程的其他插件会往 stdout 打非 JSON 行**（启动时一条固定横幅，偶发还有一条调试日志落在一轮对话中间）——本插件对出站只做记录、不修改，而严格按行 `JSON.parse` 的客户端会当场炸；还有**被取消的那一句会留在会话上下文里**，所以取消之后紧接着追问，实测偶发（约 2/7）模型挑旧那条来答，帧还是 `end_turn`，客户端无从分辨——这是模型层的手感，不是传输层的契约。

再加一条体感：启动后头几秒 stdout 是安静的（上游初始化的时间），别把这段当成没挂上。

## 卸掉
```sh
npx @deepseek-ai/dsh plugin --profile acp remove dsh-acp-steer
```

然后重启 DSH。官方 `acp` 行从头到尾没被改过，只是被 `disabled: true` 关掉，删掉本插件就自动恢复，并且保留原来的 `config`。

两件收尾：按上面「配置要挪个位置」搬过家的，要把 `- id: acp-steer` 那一块从自己的 `cordis.patch.yml` 里删掉（否则每次启动一条 `patch: entry "acp-steer" not found`），并把 provider/model 搬回 `acp` 行——不搬就回落到默认路由了。

## 深入阅读

| 文档 | 内容 |
|---|---|
| [docs/pitfalls.md](docs/pitfalls.md) | 12 条硬约束，每条都是真故障换来的 |
| [docs/design.md](docs/design.md) | 传输层的状态机、为什么这样定语义 |

## 开发

```sh
npm test
```

测试不起真模型、不连网络：喂 JSON-RPC 帧进出，断言转向被调用、id 被扣下、该轮结束后按同一个 `stopReason` 回掉。

## License

[MIT](./LICENSE)
