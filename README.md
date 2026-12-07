# dsh-codex-compact

DeepSeek Harness Desktop 的星驰请求前保护与上下文压缩插件，提供主动历史打包、本地长度摘录、`/compact` 和 `/new`。

适配版本：`@deepseek-ai/dsh` `0.2.3-alpha.2`。插件包含 Host 端压缩逻辑和 Web 客户端命令，主要用于 DSH Desktop。

## 功能

### 请求前主动保护与 `/turn-guard`

从 `1.4.0` 起，普通星驰模型请求会先经过 Host 的 `llm/stream` 保护。在同一 session ID 中把较早的用户消息、助手回复和已完成的工具往来打包为历史数据；小请求保持原样，原始 Session 事件及附件引用保持完整。这里借鉴的是 [Magpie 星驰保护插件](https://github.com/Pickkjouska/magpie-plugin-xingchi-turn-guard) 的公开行为，采用 DSH 消息结构独立实现。

轮次打包保留完整历史文本；当请求仍超过长度预算时，可进一步生成明确标识为有损的本地摘录。该摘录不调用额外模型，也不是语义摘要。当前真实用户输入、system/developer 指令、媒体与未结束的工具依赖保持原生。依赖结构冲突时跳过变换；受保护内容本身超预算时保留内容并在状态中报告，保护器不会宣称已满足预算。

| 选项 | 默认值 | 作用 |
| --- | --- | --- |
| `historyPacking` | `true` | 总开关；关闭后停用主动打包与长度摘录。 |
| `maxTurns` | `15` | 原生用户消息预算；`0` 停用此项主动预算，其他值至少 `2`。 |
| `maxModelTurns` | `15` | 原生模型输出条目预算，计入助手文本、推理和工具调用；`0` 停用此项主动预算。 |
| `contextCompression` | `true` | 超长度预算时允许有损本地摘录；关闭后只做无损打包。 |
| `maxInputBytes` | `196608` | DSH 请求 JSON 的估算 UTF-8 字节预算，最小 `4096`。 |
| `summaryMaxChars` | `16000` | 本地摘录字符预算，最小 `512`。 |
| `recentModelTurns` | `6` | 优先原生保留的近期模型输出条目数，必要时减少已完成的往来。 |
| `providers` | `["xingchi"]` | 默认匹配 ID 中含 `xingchi` 的 provider；其他列表项按完整 provider ID 匹配。 |

查看本会话最近一次请求的处理结果、有效学习预算和配置：

```text
/turn-guard
```

修改参数与恢复默认配置：

```text
/turn-guard maxTurns:15 maxModelTurns:15 recentModelTurns:6
/turn-guard contextCompression:false
/turn-guard providers:xingchi,my-provider
/turn-guard historyPacking:false
/turn-guard reset
```

配置保存到 `$DSH_HOME/dsh-codex-turn-guard.json`。明确的 `session_turn_limit_exceeded` 错误会产生更保守的学习预算，按 provider 与模型的哈希分组、有效一小时，并取配置与学习预算中的较小值。错误里的“已回复 100 轮”按被拒绝时的计数处理；不会认定它就是服务器的准确上限。缓存不保存 API Key 或对话内容；换账号或端点后可能暂时沿用该 provider/model 的保守预算。缓存写入失败不阻断当前请求。

为避免“双击命令”和“上限错误后反复新建会话”：同一会话内的 `/compact` 动作带执行期去重；自动恢复创建的新会话再次报上限时不会继续链式 fork；自动恢复只绑定本会话真实用户输入的失败轮，不把继承 prompt 或 agent-message 当成新失败输入。普通请求若连续 12 个纯工具轮且已超出模型输出预算，会停止自动续作并要求人工检查未闭合的工具调用或任务目标，避免模型在同一目标上无限循环。手动 `/new` 不受这些自动恢复限制。

从 `1.4.2` 起，保护的请求还会**轮换发往上游的会话标识**：本地会话和磁盘记录完全不变，但每次请求发送给星驰的是按本地会话派生的稳定替代 ID（同一本地会话内复用，保证工具链和缓存连贯），不再使用真实 session ID。因为星驰按会话标识累计轮次上限，这等效于每次新会话都从零计数，从源头避免 `session_turn_limit_exceeded`。`/turn-guard` 状态里会显示本次使用的 `upstreamSessionId`。

从 `1.4.3` 起，轮换 ID 命中轮次上限即自动作废：请求以 `session_turn_limit_exceeded` 等轮次错误收尾时，该 ID 立即失效，下一次请求自动携带全新的替代 ID，已撞墙的会话无需手动处理。同一身份连续 3 次轮换后仍撞墙（说明上游大概率按账号维度计数，换 ID 已无意义）则停用该身份的轮换，回退为直发真实 session ID，避免无限换号循环；`/turn-guard` 状态中的 `rotationFailures` 可查看作废次数。关闭 `historyPacking` 会同时停用轮换，恢复直发真实 ID。

从 `1.4.5` 起，`/compact` 的摘要请求也纳入上游会话标识轮换：同一 provider/模型的摘要请求共用一个独立的 `rot-` 标识（跨会话、跨批次复用，保留上游提示缓存），不再每次随机 UUID；摘要流命中轮次上限时该标识立即作废，`/compact` 自动用新标识重试，连续 3 次仍撞墙则提示更换摘要模型。手动 `/new` 不再先执行压缩，直接以完整历史 fork 新会话并重发上一条输入（上游轮次计数已由轮换标识归零）；轮次上限触发的自动恢复仍保留压缩步骤。

从 `1.4.4` 起：`/new` 与自动恢复里的压缩步骤更抗断流——上游摘要流“未发送终止事件就断开”（`ended before a terminal response event`）、`terminated` 等传输层错误现在会被识别为临时错误并自动重试；重试等待期间用户取消会显示“压缩已取消”而不是裸中止错误。压缩边界解析失败（如命令事件缺失）时不再阻断 `/new`，而是跳过显式截点、按默认边界继续 fork 并提示原因。

`maxInputBytes` 统计的是 DSH 消息、工具等请求字段的 JSON 估算，不是适配器序列化后的 HTTP 包大小或 Token 数，图片编码后的体积可能更大。`/compact` 继续走独立模型摘要路径；普通请求经过保护后如果仍收到轮次错误，现有自动压缩、分叉与单次重发流程继续兜底。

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
- 手动命令使用本插件的压缩后端，摘要输出上限为 8192 tokens。

命令可选参数：`/compact provider:供应商 model:模型名`，用于临时指定生成摘要的模型（不影响对话模型）。历史过短、会话正在运行或已有压缩任务时，会显示提示。

隔离摘要请求会根据目标模型的 `contextWindow` 自适应计算单次字符预算（最高 60 万字符；未暴露窗口容量时保守限制为 transcript 12 万字符、单条消息 3 万字符），图片/文件块替换为占位说明并剥离跨模型不兼容的 `reasoningEffort`。当单次请求仍超出预算（如超大历史或超长单条输出）时，会自动切换为**分批滚动摘要**——按顺序将每批历史增量折叠进同一份结构化摘要，既不直接报错也不丢弃早期上下文。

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

- `turn-guard.js`：纯请求变换，统计用户与模型输出条目，进行历史打包与本地长度摘录。
- `guard-state.js`：配置持久化及按 provider/model 学习的短期保守预算。
- `index.js`：Host 端。拦截普通模型请求，注册 `/turn-guard` 与 agent 作用域的 `/compact`，并把模型摘要请求隔离为独立 transcript。
- `client.js`：Web 客户端。注册 `/new` 命令，先压缩，再以 `increaseTitle: false` fork 新会话，继承模型与思考强度，切换界面并归档原会话，最后调用 Host 接口重发上一条输入；轮次上限自动恢复使用同一流程并绑定失败轮次。

`cordis.patch.yml` 会：

- 禁用基础 `compaction-basic` 和 `command-compact` 行；
- 插入 `codex-compact-backend`，配置为 `auto: false`、`maxTokens: 8192`；
- 插入 `dsh-codex-compact` 命令插件。

## 文件结构

```text
dsh-codex-compact/
├── client.js              # Web 客户端：/new 命令
├── index.js               # Host：请求保护、命令与摘要隔离
├── turn-guard.js          # 历史打包与本地摘录
├── guard-state.js         # 配置和预算学习缓存
├── cordis.patch.yml       # bundle patch
├── package.json
├── locale/
│   ├── zh.json
│   └── en.json
├── icon.svg
└── test/
    ├── verify.cjs         # 回归测试入口
    ├── fork-boundary.cjs  # 原生分叉边界与首个模型请求回归
    ├── turn-guard.cjs     # 轮数、字节预算、依赖与受保护内容
    ├── guard-runtime.cjs  # 原生 LlmRuntime 钩子、配置与预算学习
    └── inspect-turn-limit.cjs # 指定会话的只读元数据检查
```

## 验证

测试需要在 DSH 运行环境中执行，因为 `DSH_INSTALL_DIR` 用于解析当前安装版本的 DSH 包。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "<DeepSeek Harness.exe>" "<path-to-dsh-codex-compact>\test\verify.cjs"
```

测试覆盖 patch、manifest、locale、客户端 `/new` 契约、轮次上限恢复与失败轮次绑定、切换后单次重发、按失败输入去重及旧会话恢复后的新输入、压缩失败后续接、原文及图片/文件附件完整保留、命令注册、参数校验、忙会话保护、原生压缩事务、压缩中后台消息导致默认分叉漏摘要的复现、明确截点分叉后的首次离线模型请求、系统消息与尾部消息保留、取消行为、agent 挂载与卸载清理，以及卸载时等待进行中的摘要请求完成。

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
