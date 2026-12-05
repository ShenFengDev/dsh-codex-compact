# dsh-codex-compact

DeepSeek Harness Desktop 的 Codex 风格上下文压缩插件，提供 `/compact` 与静默切换的 `/new`。

适配版本：`@deepseek-ai/dsh` `0.2.3-alpha.2`。插件包含 Host 端压缩逻辑和 Web 客户端命令，主要用于 DSH Desktop。

## 功能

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

1. 基于当前历史 fork 出新会话（**不会自动压缩**）；
2. 新会话使用全新的 session ID，用来重置服务端按 session 统计的模型轮次；
3. 新会话标题不追加 `(1)`、`(2)` 之类后缀；
4. 如果原会话已有选中的模型和思考强度，会在新会话中继承对应配置；
5. 界面立即切换到新会话；
6. 如果原会话处于置顶状态，新会话会继承置顶；
7. 原会话自动归档，从常规会话列表移除。

如果需要压缩后再续接，先手动执行 `/compact`，再执行 `/new`。

当会话收到 xingchi 的 `session_turn_limit_exceeded`（105 轮上限）错误时，插件会自动执行一次 `/compact`，随即自动 `/new` 新开会话并切换界面。若自动压缩失败，仍会直接新建会话，避免卡在报错页；该自动流程每个会话同时只会触发一次。

当前 DSH 没有永久删除 Session 的公开 API，因此 `/new` 通过“归档原会话”实现删除旧对话入口的效果。旧会话仍可在归档视图中找到并恢复。

### 自定义压缩模型（左侧栏）

左侧栏新增「压缩模型」面板，点击后列出当前 DSH 已导入的全部模型（按 provider 分组）。选中某个模型后，`/compact` 与 `/new` 生成摘要时会使用该模型，对话本身仍使用你为每个会话选择的模型。选择由 Host 持久化到 `$DSH_HOME/dsh-codex-compact.json`，换浏览器或换设备后仍然生效；选择「跟随会话（默认）」即清除该文件内容，恢复用当前会话最近回答的模型生成摘要。

## 安装

在 DSH 中安装本地 bundle，指向本目录。如果用 Git 获取：

```powershell
git clone https://github.com/ShenFengDev/dsh-codex-compact.git
```

然后在 DSH 插件管理中将仓库目录添加为本地 bundle，并启用 `dsh-codex-compact`。启用后需要刷新 Web 界面，确保客户端 `/new` 命令被加载。

## 实现说明

插件由两部分组成：

- `index.js`：Host 端。注册 agent 作用域的 `/compact`，替换原生 `/compact`，并拦截压缩摘要请求，把旧历史编码成独立 transcript 后用新的 session ID 请求摘要。
- `client.js`：Web 客户端。注册 `/new` 命令，以 `increaseTitle: false` fork 新会话，继承模型与思考强度，切换界面，再归档原会话。

`cordis.patch.yml` 会：

- 禁用基础 `compaction-basic` 和 `command-compact` 行；
- 插入 `codex-compact-backend`，配置为 `auto: false`、`maxTokens: 8192`；
- 插入 `dsh-codex-compact` 命令插件。

## 文件结构

```text
dsh-codex-compact/
├── client.js              # Web 客户端：/new 命令
├── index.js               # Host：/compact 命令与摘要隔离
├── cordis.patch.yml       # bundle patch
├── package.json
├── locale/
│   ├── zh.json
│   └── en.json
├── icon.svg
└── test/
    └── verify.cjs         # 回归测试
```

## 验证

测试需要在 DSH 运行环境中执行，因为 `DSH_INSTALL_DIR` 用于解析当前安装版本的 DSH 包。

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "<DeepSeek Harness.exe>" "<path-to-dsh-codex-compact>\test\verify.cjs"
```

测试覆盖 patch、manifest、locale、客户端 `/new` 契约、命令注册、参数校验、忙会话保护、原生压缩事务、系统消息与尾部消息保留、取消行为、agent 挂载与卸载清理，以及卸载时等待进行中的摘要请求完成。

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
