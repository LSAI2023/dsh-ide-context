# dsh-ide-context

[English](README.md) | 中文

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) bundle：把你当前在 IDE 里的状态带进每一轮模型——打开的文件，以及当前的文本选区（文件路径、0-based 行列区间、选中文本）。

它读取 **Claude Code IDE integration** 桥——与 Claude Code CLI 相同的 `~/.claude/ide/<port>.lock` 文件与 MCP-over-WebSocket 协议——因此一个 bundle 同时支持 **IntelliJ IDEA** 与 **Visual Studio Code**。

## 安装

```sh
dsh plugin add github:LSAI2023/dsh-ide-context
```

然后启动一个列出了该 bundle 的 profile：

```sh
dsh --profile web
```

## 配置

用户可在自己 profile 的 `cordis.patch.yml` 里覆盖任意键（它在所有 bundle 层之后应用）：

```yaml
- id: ide-context
  config:
    refreshIntervalMs: 30000  # 可选；省略或 0 表示每次状态变化都注入
    pollIntervalMs: 5000      # 可选；打开文件/选区的轮询间隔
    lockDir: ~/.claude/ide    # 可选；IDE <port>.lock 文件所在目录
```

`refreshIntervalMs` 必须是非负安全整数。省略或 `0` 表示只要 IDE 状态自上次注入以来发生变化就注入；正值会额外抑制距最近一次注入不足该毫秒数的注入。`pollIntervalMs` 默认 `5000`。`lockDir` 默认 `~/.claude/ide`。

## 模型看到什么

每当 IDE 状态变化的一轮，会有一条带来源标签的上下文消息，例如：

```text
ide context (turn 1):
ide: IntelliJ IDEA
opened files (2):
- /work/project/src/main/java/com/example/Main.java
- /work/project/pom.xml
The user selected lines 15 to 19 from /work/project/src/main/java/com/example/Main.java:
    public static void main(String[] args) {
        System.out.println("hello");
    }

This may or may not be related to the current task.
```

选区块采用 Claude Code 的编辑器选区结构：1-based 的闭区间行号、选中文本，以及一句固定的 "可能相关也可能无关" 结尾。打开的文件由 `workspaceFolders` 与当前会话工作目录**精确匹配**的那个 IDE 解析，都不匹配时回退到最新的 lock。

## Web 界面

在 Web profile 中，bundle 还包含浏览器端模块。它会在输入框工具栏左侧（`conversation.input.left`）渲染一个紧凑状态 chip，实时显示当前会话工作区对应的 IDE 状态：

- 有选区时：显示选中文件与 1-based 闭区间行号（例如 `Main.java:15–19`），并显示打开文件的数量（例如 `4 个文件`）；
- 没有选区时：显示第一个打开的文件，以及其余文件的 `+N` 计数；
- 悬停可查看完整的打开文件列表与完整路径。

该 chip 每秒轮询一次仅限 owner 访问的 Host 路由（`/api/ide-context/snapshot`）；会话没有工作区、IDE 尚未上报数据、或共享 bridge 正跟随其他工作区时自动隐藏。该路由是只读的：bridge 只跟随最近一次实际运行 turn 的会话所在工作区，因此来自其他项目的并行会话（多浏览器标签页、同时使用 TUI）不会互相争抢同一个 IDE 连接。发送到浏览器的 UI 数据只包含文件路径与行号，**不包含选中文本**；选中文本仍只通过每轮的上下文注入进入模型。TUI、headless 等其他 profile 仍只使用 Host 侧的上下文注入。

## 依赖要求

- DeepSeek Harness `0.4.0-rc.1` 或 `0.4.x` 中的更新版本（由 `engines.dsh: ^0.4.0-rc.1` 声明）。
- 需要一个正在运行的 Claude Code IDE 会话，且已写出有效的 `~/.claude/ide/<port>.lock` 文件。
- 沙箱必须允许读取 `~/.claude/ide`；不允许时插件记录警告且不注入任何内容。

## 注意事项

- **工作区匹配** —— 桥优先选择 `workspaceFolders` 包含当前会话工作目录（精确或父目录）的那个 IDE，都不匹配时回退到最新的 lock。IntelliJ 与 VS Code 同时打开时，以你启动 dsh 所在的项目为准。
- **按项目范围过滤** —— 打开的文件与选区会过滤到会话工作目录及匹配到的 IDE 的 `workspaceFolders` 之下；无关项目的文件以及虚拟文档（`git:`、`output:` 等）会被丢弃，只返回当前项目的上下文。
- **IntelliJ 选区是推送式** —— 插件连接之前做出的选区不会回填；VS Code 额外支持轮询。
- **平台** —— 已支持原生 macOS 与原生 Windows（Windows 上 `~/.claude/ide` 解析为 `C:\Users\<user>\.claude\ide`，盘符比较不区分大小写）。WSL（Linux 宿主 + Windows IDE）的路径/主机转换尚未实现。
- 运行时 peer 依赖 `@deepseek-ai/dsh-llm` 与依赖 `@deepseek-ai/schemastery` 从 DeepSeek Harness 安装中解析。
- **从 0.1.x 升级** —— 读取记录使用生产者自有的来源类型 `plugin:ide-context`。DSH 的 v4 会话迁移会把旧的 `plugin` 来源重写为同一个类型，因此已有会话的注入历史会延续，升级后不会重复注入。

## 开发

本仓库自包含：TypeScript 源码位于 `src/`，用 esbuild 构建到发布的 `index.js`。

```sh
npm install            # devDependencies（esbuild、typescript、@types/node、vitest、DSH 0.4.0-rc.1 类型包）
npm run check:types    # 以 DSH 0.4.0-rc.1 类型检查 src/
npm run build          # 将 src/index.ts 打包为 index.js，并复制 src/client.js -> client.js
npm run check:build    # 重新构建，并在提交的 index.js/client.js 与 src/ 漂移时报错
npm test               # 构建、单元测试，以及针对本地假 IDE 桥的实时冒烟测试
```

构建会把 `@deepseek-ai/*` 与 `node:*` 保持为外部依赖，因此运行时依赖仍从 DeepSeek Harness 安装中解析，与之前一致。

> `index.js` 与 `client.js` 是已提交的构建产物：本包直接从 GitHub 以编译后的 JS 形式被消费，因此必须与 `src/` 保持同步。修改 `src/` 后请运行 `npm run build`（或 `npm run check:build`，它会重新构建并在产物漂移时报错）。执行一次 `node install-hooks.mjs` 可启用 pre-commit 检查，CI 亦执行同样的校验。

## 源码

实现已按职责拆分为 `src/` 下的多个模块：

- `src/index.ts` —— 装配入口：re-export 公共 API 并挂载 pre-step 监听器。
- `src/types.ts` —— 领域模型（`IdeSnapshot`、`IdeSelection`）与配置 schema。
- `src/constants.ts` —— 共享名称、默认值与可调参数。
- `src/platform.ts` —— 路径/URI 处理，置于 `Platform` 抽象之后（为 Windows 预留）。
- `src/lock.ts` —— 锁文件发现与工作区选择。
- `src/ws.ts` —— 零依赖 RFC 6455 WebSocket 客户端。
- `src/protocol.ts` —— MCP 工具结果解析。
- `src/bridge.ts` —— 连接生命周期 + 快照维护（`IdeBridge`）。
- `src/format.ts` —— 快照渲染，置于 `SelectionRenderStrategy` 之后。
- `src/client.js` —— 注册到 `conversation.input.left` 的 Web 客户端半边；构建时原样复制为 `client.js`。
- `tests/ide-context.spec.ts` —— 锁文件发现、渲染与 DSH 0.4 pre-step 集成的单元测试。
- `tests/client.spec.ts` —— 检查浏览器模块注册了正确的槽位条目与语言词典。
