# Observe external sessions; do not own them

We need one session list for Claude Code, Codex, opencode and Pi while keeping each agent's terminal and editor panel as the place where work happens. Rather than running agents ourselves through the Agent Host or an embedded SDK, Agent Sessions reads each agent's own session store and hands an existing session back to its CLI (`claude --resume <id>`) or its editor panel. This keeps all four agents usable without writing a harness per agent, avoids the Agent Host's provider and model constraints, and never writes a session another process may own. The cost is that status is inferred from live-process queries and transcript tails, and that in-app conversation reading and messaging are out of scope.

## Considered Options

- **Agent Host ownership** (VS Code runs the agent). Rejected because it needs a harness per agent, and the shipped Agent Host supports only Claude, Codex and Copilot, with its own provider and model limits.
- **An extension.** Rejected because an extension cannot mount or control the native Explorer and Source Control views.
