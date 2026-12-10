# dsh-codex-compact

DeepSeek Harness Desktop 的 Codex 风格 `/compact` 与 `/new` 插件，附带上游会话标识轮换和工具错误提示。

适配版本：`@deepseek-ai/dsh` `0.2.3-alpha.2`。插件包含 Host 端压缩逻辑和 Web 客户端命令，主要用于 DSH Desktop。

## 功能

### 轮次上限：按请求体轮数主动压缩

星驰的「已回复 N 轮」上限（`session_turn_limit_exceeded`）按**请求体里的 assistant 消息条数**计算，与 `sessionId` 无关——实测即使完全不发送会话标识，101 轮的历史同样被拒。因此换 ID 无法重置计数，唯一有效的手段是在撞墙之前把历史压下去。

**自动压缩**：会话结束一轮、进入空闲状态时，若下一次请求将携带 90 条及以上 assistant 消息，插件自动执行一次压缩。压缩发生在原生 maintenance 事务内（唯一合法时机），用户与模型都无感知，也不会中断工具链。压缩后请求体只剩摘要加最近几条消息，下一轮计数从低位重新累积。

**仅对 `https://api.xingchiapi.com/v1` 生效**：该轮次上限是这个端点的策略，其他服务商各有自己的限制。插件从当前 provider 的 adapter 配置读到 `baseURL` 并比对主机名，只有指向 `api.xingchiapi.com` 的路由才会自动压缩；其余端点即使历史很长也不会被触发，历史原样保留。

**判定只看界面当前选中的 provider**：`session.requestHeader()` 记的是「上一次真的发出去的请求」的路由，在模型选择器切走之后、下一条请求发出之前它仍然是旧值；`agent.options.provider` 则是会话创建时的初始路由。两者都不代表当前选择。插件改读 Agent 的模型选择投影（`agent.model.current()`，取值等于「待生效选择 ?? 上次使用的选择」），因此在选择器上切到别的 provider 后立刻生效，不会因为旧 header 残留而误压。

**同会话重复触发**：压缩后轮数降下来，需再积累约 90 轮才会再次触发，不会每轮都压。

**摘要必须带交接结构**：原生压缩的摘要指令由宿主内置且不可配置，插件在同一次摘要请求末尾追加要求，让摘要固定包含「目标状态 / 已变更文件清单 / 关键命令结果 / 用户中途纠偏」四节。续跑的模型因此能直接知道哪些文件已改、哪些命令跑过、用户否决过什么，而不是只读到一段笼统的叙述。

**压缩后轮换上游缓存键**：压缩改写了历史，上游为该前缀建立的 KV 缓存必然失效。插件在压缩成功后退役该会话当前的上游标识，下一次请求据此派生新的 `sessionId`——星驰把它用作 `prompt_cache_key`——从而在冷缓存下重新开始，而不是继续用一个再也命中不了旧缓存却仍被复用的键。

**恢复结果会校验**：`recovery-boundary` 在返回分叉截点的同时报告新会话将携带的 assistant 轮数与该端点的预算。若压缩后轮数仍不低于预算，客户端会明确提示「新会话可能再次触顶」，而不是静默分叉进同一堵墙。

**保留的标识替换**：请求仍会把 `sessionId` 替换为按本地会话派生的替代 ID（`rot-` 前缀），本地会话与磁盘记录保持不变；它不参与轮次上限的判定，只影响上游缓存亲和与日志关联。`/turn-guard` 状态中的 `upstreamSessionId`、`rotationFailures` 可查看当前进度。

**请求内容本身不被改写**：除 `sessionId` 外，messages、tools 等字段原样转发，避免任何历史重写影响模型看到的内容。

### 工具错误提示

工具层的两类拒绝信息会附带具体修正建议：`pwsh` 因权限升级参数被拒时，提示应删除的字段；`glob` 因输出超限被拒时，提示如何缩小范围。无法通过校验的 `pwsh` 权限升级参数会在执行前成对移除（`justification` 为空串时连同 `sandbox_permissions` 一起删除），让本无升级意图的调用直接成功。

### `/turn-guard`

查看本会话最近一次请求的状态：

```text
/turn-guard
```

修改生效的 provider 列表与恢复默认：

```text
/turn-guard providers:xingchi,my-provider
/turn-guard reset
```

配置保存到 `$DSH_HOME/dsh-codex-turn-guard.json`，只包含 `providers`。自动压缩与上游标识轮换都按这份列表判断是否生效；列表外 provider 的请求原样转发，历史也不会被自动压缩。早期版本写入的学习型预算（`maxTurns`、`maxModelTurns`）已随本地历史打包逻辑一起移除，再设置会直接报错，配置文档在下次写入时会被改写成只含 `providers` 的新格式。

为避免“双击命令”和“上限错误后反复新建会话”：同一会话内的 `/compact` 动作带执行期去重；自动恢复创建的新会话再次报上限时不会继续链式 fork；自动恢复只绑定本会话真实用户输入的失败轮，不把继承 prompt 或 agent-message 当成新失败输入。手动 `/new` 不受这些自动恢复限制。


### `/compact`

会话空闲时输入：

```text
/compact
```

插件会：

- 将较早的对话压缩为结构化工作摘要；
- 保留系统消息和最近的完整消息，保留工具调用与结果配对；
- 使用独立的摘要请求，避免旧会话的多轮历史触发服务端轮次上限；
- 显示被压缩的历史条目数和估算 token 数；
- 手动命令使用本插件的压缩后端；摘要输出上限由压缩引擎配置决定（默认 65536），不受本插件改写。

命令可选参数：`/compact provider:供应商 model:模型名`，用于临时指定生成摘要的模型（不影响对话模型）。历史过短、会话正在运行或已有压缩任务时，会显示提示。

**取消与保活**：压缩是 Host 侧事务，不绑定发起它的浏览器连接——页面切到后台、失去焦点或连接短暂中断都不会中止压缩。要停止就在压缩期间发送 `/compact cancel`，中途取消会让原生事务整体回滚，历史保持原样；`/compact status` 可查看是否正在压缩及已用时间。同一会话同时只允许一个压缩。

**摘要必须更小**：压缩引擎会比对摘要与被替换内容，摘要不比原文短就整体回滚。因此「交接四节」（目标状态 / 已变更文件 / 关键命令 / 用户纠偏）只在 60 轮以内的会话里要求——更长的历史加上这些文字会让摘要反而变大，把一次本来能成功的压缩变成失败。超长历史走引擎原生摘要，失败时会明确说明「压缩未能减少历史体积」并保留原始历史。

隔离摘要请求会根据目标模型的 `contextWindow` 自适应计算单次字符预算（最高 60 万字符；未暴露窗口容量时保守限制为 transcript 12 万字符、单条消息 3 万字符），图片/文件块替换为占位说明，并移除会话继承的 `reasoningEffort`；摘要模型声明支持 `low` 时，单次摘要和分批滚动摘要都显式使用 `reasoningEffort: 'low'`。未声明支持 `low` 或元数据查询失败时保留模型默认行为，避免发送不支持的档位。当单次请求仍超出预算（如超大历史或超长单条输出）时，会自动切换为**分批滚动摘要**——按顺序将每批历史增量折叠进同一份结构化摘要，既不直接报错也不丢弃早期上下文。

摘要服务返回 `upstream_error`、`429/502/503/504`、`pi-ai stream idle timeout` 等临时错误时，插件会自动重试最多 3 次（退避 1 秒、2 秒）。重试仍失败时会明确提示服务暂时不可用，原始历史保持完整。

### `/new`

输入：

```text
/new
```

插件会按顺序执行：

1. 记录上一条用户输入；
2. 基于当前完整历史 fork 出使用全新 session ID 的会话（不先压缩；上游轮次计数已由轮换标识归零，压缩非必需）；
3. 新会话标题不追加 `(1)`、`(2)` 之类后缀；
4. 如果原会话已有选中的模型和思考强度，会在新会话中继承对应配置；
5. 界面立即切换到新会话；
6. 如果原会话处于置顶状态，新会话会继承置顶；
7. 原会话自动归档，从常规会话列表移除；
8. 在新会话重发上一条用户输入的完整原文、图片与文件附件，即使该输入此前已经得到回答。

压缩失败时仍会新建会话并重发；读取上一条输入失败时保留原会话并显示原因。自动恢复（轮次上限触发）仍会先执行一次 `/compact` 再以完成事件的明确截点分叉，避免压缩期间到达的后台消息让默认分叉截在摘要提交之前。

当会话收到 xingchi 的 `session_turn_limit_exceeded` 轮次上限错误时，插件会绑定失败轮次的原始用户输入，等待该轮次收尾，再自动执行一次 `/compact`，随即自动 `/new` 新开会话并切换界面，最后自动重发那条因轮数上限而未得到回答的输入。原文空格、换行、图片和文件附件均保留；原输入仍在新会话的有效历史中时，直接基于该输入重新发起回答，避免重复追加；已被摘要替换时，从原始日志恢复完整内容。若自动压缩失败，仍会直接新建会话并重发；重复及延迟到达的同一失败输入通知不会再次开会话或重发；取消归档后，同一旧会话中另一条新输入触发上限时仍可自动恢复。定位原输入失败时保留旧会话并显示原因；重发失败时在新会话显示提示，原输入仍可从归档会话找回。手动 `/new` 则会明确重发上一条用户输入，即使它此前已经得到回答。

当前 DSH 没有永久删除 Session 的公开 API，因此 `/new` 通过“归档原会话”实现删除旧对话入口的效果。旧会话仍可在归档视图中找到并恢复。

### 自定义压缩模型（左侧栏）

左侧栏新增「压缩模型」面板，点击后列出当前 DSH 已导入的全部模型（按 provider 分组）。选中某个模型后，手动 `/compact` 与轮次上限恢复中的自动压缩会使用该模型，对话本身仍使用你为每个会话选择的模型。选择由 Host 持久化到 `$DSH_HOME/dsh-codex-compact.json`，换浏览器或换设备后仍然生效；选择「跟随会话（默认）」即清除该文件内容，恢复用当前会话最近回答的模型生成摘要。

## 安装

在 DSH 中安装本地 bundle，指向本目录。如果用 Git 获取：

```powershell
git clone https://github.com/ShenFengDev/dsh-codex-compact.git
```

然后在 DSH 插件管理中将仓库目录添加为本地 bundle，并启用 `dsh-codex-compact`。启用后需要刷新 Web 界面，确保客户端 `/new` 命令被加载。

## 实现说明

插件的主要模块：

- `guard-state.js`：配置持久化及按 provider/model 学习的短期保守预算。
- `stream-guard.js`：流式响应的工具调用修正。
- `index.js`：Host 端。替换上游会话标识、注册 `/turn-guard` 与 agent 作用域的 `/compact`，并把模型摘要请求隔离为独立 transcript。
- `client.js`：Web 客户端。注册 `/new` 命令，以 `increaseTitle: false` fork 新会话，继承模型与思考强度，切换界面并归档原会话，最后调用 Host 接口重发上一条输入；轮次上限自动恢复使用同一流程并绑定失败轮次。

`cordis.patch.yml` 会：

- 禁用基础 `compaction-basic` 和 `command-compact` 行；
- 插入 `codex-compact-backend`，配置为 `auto: false`、`maxTokens: 8192`；
- 插入 `dsh-codex-compact` 命令插件。

## 文件结构

```text
dsh-codex-compact/
├── client.js              # Web 客户端：/new 命令与恢复编排
├── index.js               # Host：会话标识轮换、压缩、命令与 RPC
├── stream-guard.js        # 流式工具调用修正
├── guard-state.js         # provider 名单配置持久化
├── cordis.patch.yml       # bundle patch
├── package.json
├── CHANGELOG.md           # 逐版本变更记录
├── locale/
│   ├── zh.json
│   └── en.json
├── icon.svg
└── test/
    ├── verify.cjs              # 回归测试入口
    ├── auto-compact.cjs        # 空闲自动压缩与端点范围
    ├── provider-gate.cjs       # 只按当前选中的 provider 触发
    ├── compaction-stall.cjs    # 卡死上游的取消与失败退避
    ├── keepalive.cjs           # 压缩保活、取消与状态
    ├── summary-size.cjs        # 摘要必须小于被替换内容
    ├── recovery-quality.cjs    # 交接四节与恢复边界预算
    ├── recovery-chain.cjs      # 连续恢复不只走一跳
    ├── transient.cjs           # 瞬时错误的分类与重试
    ├── stream-guard.cjs        # 工具调用流修正
    ├── fork-boundary.cjs       # 原生分叉边界与首个模型请求回归
    ├── guard-runtime.cjs       # 原生 LlmRuntime 钩子与配置
    └── inspect-turn-limit.cjs  # 指定会话的只读元数据检查
```

## 验证

测试需要在 DSH 运行环境中执行，因为 `DSH_INSTALL_DIR` 用于解析当前安装版本的 DSH 包。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "<DeepSeek Harness.exe>" "<path-to-dsh-codex-compact>\test\verify.cjs"
```

测试覆盖 patch、manifest、locale、客户端 `/new` 契约、轮次上限恢复与失败轮次绑定、切换后单次重发、按失败输入去重及旧会话恢复后的新输入、压缩失败后续接、原文及图片/文件附件完整保留、命令注册、参数校验、忙会话保护、原生压缩事务、压缩中后台消息导致默认分叉漏摘要的复现、明确截点分叉后的首次离线模型请求、系统消息与尾部消息保留、取消行为、agent 挂载与卸载清理、卸载时等待进行中的摘要请求完成、空闲自动压缩的触发范围（含「选择器切走后旧请求头不得触发」的死锁回归）、卡死上游的取消与失败退避、交接四节的轮数门槛、以及更新日志与版本号一致。

## 更新日志

每个版本的变更写在 [CHANGELOG.md](CHANGELOG.md)，按版本倒序、逐条说明新增与修复，并标注对应提交。

**规则**：改 `package.json` 的 `version` 就必须在 `CHANGELOG.md` 顶部补一节同名条目（`## x.y.z — YYYY-MM-DD`）。测试会断言最新条目与 `version` 相同、版本唯一且从新到旧排列，漏写直接失败。

## 常见问题

### `/new` 没有出现在 `/` 菜单

刷新 DSH 界面，确认 `dsh-codex-compact` bundle 已启用。客户端命令需要 Web 页面重新加载后才会注册。

### 报 `cannot get property "remote.commands" without inject`

升级到 `1.2.0` 或重新安装本插件。`client.js` 必须显式注入 `remote.commands`。

### 原会话还在“所有会话”里

`/new` 归档的是原会话，不是物理删除。切换到“显示归档会话”可以看到它；这可以恢复误操作。

### 新会话标题仍有数字后缀

确认使用的是 `1.2.0`，`/new` 走 `ctx.sessions.fork({ increaseTitle: false })`，不会调用带标题递增的 `uiWorkspace.forkSession()`。

## License

MIT
