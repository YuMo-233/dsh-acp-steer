# 硬约束与已知坑

每条都是真故障换来的，改这个插件之前先读一遍。

## 1. patch 里插同 id 的行不会覆盖，会多出一条

**症状**：DSH 起来后行为异常，两个 ACP 服务抢同一对 stdio，一条请求会收到**两条**响应。

**原因**：`insert:` 是追加，不是替换。id 相同也只是追加两条。

**正确做法**：先 `- id: acp` + `disabled: true` 关掉原行，再用**不同的 id** 插入。本插件的 `cordis.patch.yml` 就是这么写的。

两个必须知道的下游现象：

- **不要在自己的 `cordis.patch.yml` 里把 `acp` 行重新 `disabled: false`。** bundle 层先合并、你自己的层后合并，写一句「开回来」就是两行同时启用，同一个 `initialize` 回两份。自查：`dsh --profile acp --dump-config`，`- id: acp` 后面必须带 `disabled: true`。
- **不要自己再 insert 一个 `acp-steer`。** 同 id 插两次不报错，`--dump-config` 里会出现两条、各带各的 `config`，实际只有一条接管 stdio，且是哪条不确定。转向静默用了旧配置时，只有这么看才发现。
## 2. patch 的 `name` 是断言，不是改名

**症状**：

```
patch: name mismatch for "acp" (expected "@deepseek-ai/dsh-acp", got "something")
```

然后这一行被跳过。

**原因**：schema 原话——*A truthy name asserts the existing plugin name rather than renaming it.* 写 `name` 表示「我确认这行的确是它」，不匹配就整行跳过。

**正确做法**：想换实现就关旧行 + 插新行，别指望改 `name`。

## 3. 改 `cordis.yml` 没用

**症状**：往 `profiles/<p>/cordis.yml` 里加的行，在 `--dump-config` 里根本不出现。

**原因**：那个文件不参与合成。它自己的注释里就写着「Edit cordis.patch.yml, not this file」。

**正确做法**：改 `cordis.patch.yml`；要发出去就打成 bundle，用 `dsh.bundle.patch`。

## 4. `config.stream` 不在 Schemastery 配置里

**症状**：想靠配置注入一个 stream，被 schema 拒绝或忽略。

**原因**：`Config` 只有 `provider` / `model` / `sessionListPageSize`。`stream` 是运行时参数，官方留它给测试用。

**正确做法**：别走配置，直接调 `apply(ctx, { ...config, stream })`——也就是本插件的做法。

## 5. 服务端模块的导出是只读的

**症状**：想 monkey-patch `createAcpAgentApp` 之类的工厂，赋值静默失败或报只读。

**原因**：`dsh-acp` 与 ACP SDK 都是 ESM（`type: module`），ESM 命名导出是不可变绑定。

**正确做法**：不能改导出，只能换调用方。而唯一能在装载时换掉参数的位置，是 `apply()` 的调用点。

## 6. 找服务端模块不能写裸包名

**症状**：

```
Cannot find package '@deepseek-ai/dsh-acp'
```

**原因**：那个包不是 profile 的依赖，裸名从插件目录解析不到。

**正确做法**：拼出安装目录再 import，Node 能直读 asar 归档，路径稳定。**但不能只认一个环境变量**，见下一条。

## 7. 内容准入逻辑只能复刻，不能 import

**症状**：想让转向的图片校验和官方完全一致，却发现无从 import。

**原因**：`dsh-acp` 整个包只 `export { Config, apply, inject, name }`。真正干活的 `admitAcpPrompt`、`decodeImage`、`assertImageRoute` 全是模块内局部函数，没导出。

**正确做法**：照官方实现复刻一份（本插件 `lib/index.js` 里的 `admitSteering`），并把它当成**需要跟着上游走的东西**——升级 DSH 后先比对这几个函数：`IMAGE_MEDIA_TYPES`、`CANONICAL_BASE64`、空内容判定、错误文案，**以及连接级的图片门禁 `supportsAcpImagePrompts`**。漏跟的后果很隐蔽：闲时发能过、忙时发被拒，两边行为不一致。

这道门禁值得单独记一笔：官方在 `initialize` 里算一次 `supportsAcpImagePrompts`（要求附件库提供栅格格式 **且** 当前路由声明 `image` 输入），把结果作为 `imageEnabled` 传给每次准入；客户端被告知 `image: false` 之后，任何图片都该回 `inline image prompts were not advertised by this connection`。插件绕开了 `AcpSession.prompt`，这道门也就跟着没了——所以 `admitSteering` 必须自己检查附件库的 `imageLimits.mediaTypes`，不能只看路由。否则同一张图：闲时发被拒，忙时发却入库转向。

顺带一条：`attachments` 和 `llm` 不完全一样。官方把 `llm` 写进了 `inject`，没它就根本不会激活，所以不要为它写「缺了怎么办」的分支（写了也是死代码）；只有 `attachments` 是可缺失服务——官方没把它写进 `inject`，本插件照样保持不写，缺服务时按官方同一个错误回，不要提前假定它一定在。

## 8. 安装目录只靠环境变量找，客户端会永远卡在启动

**症状**：某个客户端（例如由它自己的常驻服务再拉起 CLI）装上本插件后，界面一直停在「正在发送…」，十分钟后超时；同一 profile 换成官方 `acp` 行就好的。日志里只有一句含糊的 `agent exited (code 1)`，或者干脆没有错误。

**原因**：`DSH_INSTALL_DIR` 不是 DSH 给插件保证的变量，只有从桌面端自己拉起时才在环境里。父进程环境里没有它时，`apply()` 就找不到 `@deepseek-ai/dsh-acp` 而抛错——但这个 profile 的 `acp` 行是关着的，本插件是唯一的 ACP 服务，服务没起来 → 没有人回 `initialize` → 进程拿着 stdin 一直不退出。对客户端来说就是「一直在启动」，它只会重试和等，不会报错。

**正确做法**：环境变量只当第一候选，真正的兜底是**看自己是怎么被启动的**——`process.argv[1]` 就在安装目录里，往上找第一个含 `@deepseek-ai/dsh-acp` 的 `node_modules` 即可：

```js
const candidates = []
if (process.env.DSH_INSTALL_DIR) candidates.push(resolve(process.env.DSH_INSTALL_DIR, '..', '..'))
for (let dir = dirname(process.argv[1]); ; dir = dirname(dir)) {
  if (basename(dir) === 'node_modules') candidates.push(dir)
  if (dirname(dir) === dir) break
}
```

找不到时要把候选路径全部打进错误里——这类故障在客户端那边只表现为「慢」，没有提示可查，错误字符串是唯一线索。

反过来也要防一手：环境变量**有值但指向过期位置**（换机、迁移安装目录、父服务自带旧值）时，不能直接拿它当答案。先当候选验证一遍，验不出来再退回 `argv[1]`，只有全部失败才抛。

## 9. 启动失败必须自己喊一声，否则客户端只会干等

**症状**：不管因为什么原因没起来（找不到安装目录、上游改了导出、import 报错），客户端都是同一个表现：一直等 `initialize`，最后自己超时。stdout 上一个字节都没有。

**原因**：官方把 `acp` 这个插件列在 `requiredStartupEntryIds` 里，它失败会拦住启动并报错；本插件把 `acp` 行禁用了，自己顶上去，但 `acp-steer` 不在那份 required 列表里，所以它的失败只降级成一条 warning。而唯一的 ACP 服务没起来就等于没人回话。

**正确做法**：`apply()` 里包一层 try/catch，失败时在 stdout 回一帧 JSON-RPC 错误（带上客户端那个 `initialize` 的 id），再去抛。这样「挂了」和「很慢」在客户端眼里才分得开。已经这么做了，见 `reportStartupFailure`。

## 10. 已经递进去的转向撤不回来

**症状**：发完转向紧接着 `session/cancel`，工人仍然按转向的内容改了方向。

**原因**：转向是在步边界被消费的，一旦 `agent.steer()` 成功，那句话就进了这一轮的收件箱，插件没有撤回它的接口。

**正确做法**：把 `cancel` 当「别再继续」而不是「撤回我说过的话」。插件能保证的是：`cancel` 不会被排队（立刻转发）、取消之后到的那句 prompt 走新一轮而不是塞进正在死的那一轮。要真正撤销语义，得在上游的 steering 接口里做。

## 11. 取消后立刻发的那一句，不能拿到应答就马上投

**症状**：客户端的「停止并再次发送」按钮（两帧连发）之后，新那一句有时从头到尾没有任何应答。界面上就是一个永远转的圈，重连才恢复。

**原因**：父轮那条 `stopReason: cancelled` 是给客户看的，Agent 自己的阶段这时往往还是 `running`（正在收尾被中断的工具调用）。在这个窗口里把新 prompt 交给服务端，它既不是一次能转向的步边界，也不是一个干净的新轮次：消息进了收件箱，却没人接手开轮。

**正确做法**：投递前问一下 Agent 自己——`ctx.agents.get(sessionId).status === 'running'` 就再等一会儿（100 ms 一档，最多 2 秒），到点还没安静就照样投，不许无限等。

**还得有一条兜底**：就算等对了窗口，也不能假设「交了就一定有人接」。所以每个已投递的 prompt 都挂一个监视：超过 15 秒没应答、而且 Agent 报它根本没在跑任何一轮，就放弃它（`-32603`，`the session never started this prompt; send it again`），同时把被它连累的账一起结清：那一轮里已递进去的转向回一条明确的 `-32603 … send it again`，没递进去的改成自己开一轮。否则放弃父请求会把子请求一起沉到底，客户端同时丢两条。

这里的判定用时间做不了主——一轮跑十分钟是正常的。能用的是 Agent 自己的阶段：**没应答 + 没在跑 = 丢了**。但只看阶段不够：官方 bridge 在根轮 idle 之后还要等整棵子代理树排空才回话（`waitForTreeWork`），这段窗口里阶段读到的就是 `idle`，而请求明明是活的。所以判丢前还要看会话自己的事件号有没有动过（`agent.session.seq`）：动过就说明被接手了，继续等。两个证据都指向「没人接手」才判丢。

排查时开 `DSH_ACP_STEER_TRACE=1`，stderr 会一行一条决策：`admit-as-turn` / `park` / `steer` / `release` / `forward` / `abandon` / `settle` / `watch … session moved on`，带请求 id 和 session id，一眼能看出是谁把哪一句咽了。

最后一道防线是「接缝被抽掉」：整个做法靠服务端读 `config.stream` 这一个不导出的字段。若某个版本不再读它，bridge 照工作、转向静默失效，看上去就像从来没人中途插过话。所以转发第一条请求时会启动一个 10 秒的定时器，期间服务端一次都没写过 stdout 就往 stderr 打一行告警。

## 12. 转向的宣告在 `initialize` 结果里，三个答案各有后果

**症状**：客户端明明支持转向扩展，中途那句话还是排到这一轮结束后才发；插件这边一条 `_session/steering` 都没收到。

**原因**：客户端不会盲试扩展。它在握手时读 `initialize` 结果的 `_meta.steering.supported`，没这句就认为这个 Agent 只支持排队，走自己的排队 / 取消重开逻辑。`agentCapabilities` 里没有这一项，写在那里没人看。

**正确做法**：出站只改这一处——`initialize` 结果上补 `_meta: { steering: { supported: true } }`，其余字节不动（`announceSteering()`）。同时 `_session/steering` 必须在本插件里自己答，转给服务端只会换回 `-32601`，客户端会把“这方法没见过”当成“这 Agent 不支持”。

**三个答案的下游后果（按客户端自己的实现算，不是我们能定的）**：

- `injected` —— 客户端认这条已投递，安心等这一轮结束。
- `promptRequired` —— 客户端把它当普通 prompt 重发；走“转向”这条路时，会先给这一轮 1.5 秒自然收尾的宽限，还有未闭合的工具调用就继续等，否则结束这一轮再发。
- `failed` —— 同一条路上会直接结束这一轮再发。
- 不回帧、或者传输层直接报错 —— 客户端当成“无法确认”：既不重发也不回滚，人看到一条没确认的消息。

所以三个词都不能当“兜底”用：一轮真在跑的时候回 `failed`，等于让客户端把这轮干掉。只有确定了没有可塞的轮次（空闲、或者这一轮正在被取消）才回 `promptRequired`，其余真拒绝才回 `failed`——内容不合规就属于这一档，后果是客户端会结束这一轮再发。那是客户端的策略，不是本插件造成的丢活。
