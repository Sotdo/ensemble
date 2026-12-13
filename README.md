# Ensemble

English | [简体中文](README.zh-CN.md)

<p align="center">
  <img alt="Ensemble" src="docs/ensemble-icon.svg" width="112">
</p>

Ensemble is a VS Code fork built around **Agent Sessions**, based on [Code - OSS](https://github.com/microsoft/vscode). It collects Claude Code, Codex, Pi and OpenCode sessions from your machine (or from the machine hosting the remote window) into the sidebar, grouped by project and git worktree, ready to pick up where you left off.

![Agent Sessions sidebar](docs/agent-sessions.png)

## Agent Sessions

- **You choose the projects**: add projects with `+` in the view title bar and remove them from the project row; the view only shows sessions under those projects.
- **Project colors**: new projects get a color automatically, preferring unused colors and avoiding the colors of adjacent projects; project folders and worktree branch icons share the same color.
- **Live status**: reads each agent's own session registry (Claude's registry, opencode's storage and processes, and so on) to show working, waiting for you, done or closed; refreshes automatically while the view is visible.
- **Resume sessions**: double-click a session to resume it in a terminal (Claude sessions prefer the Claude Code panel); double-click a worktree to open the matching workspace.
- **Collapse old sessions**: each worktree expands only the three most recent sessions and tucks the rest under "Show more".

## Build from source

```bash
pnpm install
pnpm run gulp vscode
```

The output lands in `../VSCode-<platform>-<arch>`. Building works the same as upstream; see [How to Contribute](https://github.com/microsoft/vscode/wiki/How-to-Contribute).

## Acknowledgments

- Based on [Code - OSS](https://github.com/microsoft/vscode), MIT licensed.
- Agent status icons and badges come from Agntree (MIT).

## License

[MIT](LICENSE.txt)
