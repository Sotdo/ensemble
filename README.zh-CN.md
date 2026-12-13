# Ensemble

[English](README.md) | 简体中文

<p align="center">
  <img alt="Ensemble" src="docs/ensemble-icon.svg" width="112">
</p>

Ensemble 是一个以 **Agent Sessions** 为核心的 VS Code 分支，基于 [Code - OSS](https://github.com/microsoft/vscode)。它把本机（或远端窗口所在机器）上的 Claude Code、Codex、Pi、OpenCode 会话收进侧边栏，按项目和 git worktree 分组，随时接着用。

![Agent Sessions 侧边栏](docs/agent-sessions.png)

## Agent Sessions

- **项目由你决定**：通过视图标题栏的 `+` 添加项目，在项目行上删除；视图只显示这些项目下的会话。
- **项目配色**：新项目自动分配颜色，优先使用未占用的颜色，并避开相邻项目的颜色；项目文件夹和 worktree 分支图标使用同一颜色。
- **实时状态**：读取各 agent 自己的会话登记（Claude 的 registry、opencode 的存储与进程等），显示工作中、等待你、已完成、已关闭；视图可见时自动刷新。
- **继续会话**：双击会话在终端里恢复（Claude 会话优先在 Claude Code 面板打开）；双击 worktree 挂载对应工作区。
- **折叠旧会话**：每个 worktree 只展开最近三条，其余收进 “Show more”。

## 从源码构建

```bash
pnpm install
pnpm run gulp vscode
```

产物位于 `../VSCode-<platform>-<arch>`。构建方式与上游一致，详见 [How to Contribute](https://github.com/microsoft/vscode/wiki/How-to-Contribute)。

## 致谢

- 基于 [Code - OSS](https://github.com/microsoft/vscode)，MIT 许可。
- Agent 状态图标与徽标来自 Agntree（MIT）。

## 许可证

[MIT](LICENSE.txt)
