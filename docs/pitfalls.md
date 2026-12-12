# 硬约束与已知坑

每条都是真故障换来的，改这个插件之前先读一遍。

## 1. patch 里插同 id 的行不会覆盖，会多出一条

**症状**：DSH 起来后行为异常，两个 ACP 服务抢同一对 stdio。

**原因**：`insert:` 是追加，不是替换。id 相同也只是追加两条。

**正确做法**：先 `- id: acp` + `disabled: true` 关掉原行，再用**不同的 id** 插入。本插件的 `cordis.patch.yml` 就是这么写的。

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

**正确做法**：照官方实现复刻一份（本插件 `lib/index.js` 里的 `admitSteering`），并把它当成**需要跟着上游走的东西**——升级 DSH 后先比对这几个函数：`IMAGE_MEDIA_TYPES`、`CANONICAL_BASE64`、空内容判定、错误文案。漏跟的后果很隐蔽：闲时发能过、忙时发被拒，两边行为不一致。

顺带一条：`ctx.get('attachments')` 和 `ctx.get('llm')` 都是可缺失的服务，官方没把 `attachments` 写进 `inject`，本插件照样保持不写——缺服务时按官方同一个错误回，不要提前假定它一定在。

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
