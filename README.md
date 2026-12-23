# Clanky

[![Latest Release](https://img.shields.io/github/v/release/pablozaiden/clanky?style=flat-square&label=Latest%20Release)](https://github.com/pablozaiden/clanky/releases/latest)
[![Main Publication](https://img.shields.io/github/actions/workflow/status/pablozaiden/clanky/binary-release.yml?branch=main&style=flat-square&label=Main%20Publication)](https://github.com/pablozaiden/clanky/actions/workflows/binary-release.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Built with Bun](https://img.shields.io/badge/Built%20with-Bun-f9f1e1?style=flat-square&logo=bun)](https://bun.sh)

Clanky is a coding-agent manager for running, reviewing, and iterating on
software tasks with Copilot, Codex, OpenCode 2 and Claude Agent.
It combines a web dashboard, an authenticated CLI, isolated workspaces, live
conversation visibility, planning, and iteration in one application.

**Clanky in 46 seconds**

https://github.com/user-attachments/assets/0ce9632d-829a-4487-9d42-7e1c4957c652

**Hands-on tutorial: From Mac to phone (2 minutes)**

Start a task on your Mac, follow two subagents in Activity, and reply from
your phone. Then review the diff and try the change in a live preview.

https://github.com/user-attachments/assets/4d36537f-9769-4d65-b60f-c104878a92ba

**Guided tour: From desktop to iPhone Duo (5:42)**

Switch chats, queue a follow-up, and keep Live Voice running in the sidebar.
Then change models on your phone without losing your draft.

https://github.com/user-attachments/assets/ef0b6209-b4ff-4b44-9e41-5b038d3842ad

## Why Clanky

- **Visible changes:** work in isolated branches or worktrees and inspect
  their diff from the conversation.
- **One control plane:** manage chats, plans, automations, workspaces, terminals,
  files, and previews from the dashboard or API.
- **Local or remote execution:** run locally or use a remote Mesh host
  when the repository and agent should live elsewhere.

![Recent activity and four Loopline workspaces in Clanky on Mac](assets/screenshots/desktop/home-promo.png)

*Pick up a chat in the sidebar or open a pinned workspace.*

<details>
<summary><strong>More screenshots</strong></summary>

![Loopline Studio and its chats, completed work and terminals](assets/screenshots/desktop/workspace.png)

![Two subagent conversations in the chat's Activity view](assets/screenshots/desktop/activity.png)

![The chat diff shows a one-line fix in clock.js](assets/screenshots/desktop/chat-promo.png)

*Review the agent's changes without leaving the conversation.*

![Search finds a completed chat without returning it to the main list](assets/screenshots/desktop/search.png)
</details>

<details>
<summary><strong>Mobile screenshots</strong></summary>

![Answering the agent's question in the same Loopline chat on a phone](assets/screenshots/mobile/home-promo.png)

<img src="assets/screenshots/mobile/active-work.png" alt="Open chats and four pinned workspaces" width="32%">
<img src="assets/screenshots/mobile/workspace.png" alt="Loopline Studio overview on a phone" width="32%">
<img src="assets/screenshots/mobile/scoped.png" alt="The drawer reopens with the workspace selected" width="32%">
</details>

## Install

Start with the [Mac, Tailscale and iPhone guide](docs/everyday-use.md).
Get the [iPhone and iPad app on the App Store](https://apps.apple.com/app/clanky-agents/id6832366067),
or download the Mac app and CLI binaries from the
[latest release](https://github.com/pablozaiden/clanky/releases/latest).

Install the latest Linux or macOS CLI binary:

```bash
curl -fsSL https://raw.githubusercontent.com/pablozaiden/installer/main/install.sh \
  | sh -s -- pablozaiden/clanky
export PATH="$HOME/.local/bin:$PATH"
```

The installer verifies the release checksum and places `clanky` in
`$HOME/.local/bin`.

## Quick start

### Requirements

- Git
- An installed native Copilot, Codex, OpenCode 2 or Claude Code runtime with
  its required authentication; see [harness adapters](docs/harnesses.md)
- [Bun](https://bun.sh) only when running Clanky from source

### Start the server

```bash
# Installed binary
clanky serve

# From a source checkout
bun install
bun dev
```

Open <http://localhost:3000>. Use `CLANKY_PORT` or `CLANKY_HOST` to change the
default port or bind address.

### Use the CLI

```bash
clanky auth --base-url http://localhost:3000
clanky status
clanky api
clanky api chats --method GET
clanky schema chats
clanky ws
```

See the [getting started guide](docs/getting-started.md) for the first
workspace and chat, and the [API reference](docs/API.md) for the complete CLI
and HTTP contract.

### Run with Docker

```bash
docker run -d --name clanky --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v clanky-data:/app/data \
  ghcr.io/pablozaiden/clanky:latest
```

For a public deployment, keep port `8080` behind a reverse proxy and follow
the [deployment guide](docs/deployment.md).

## Remote execution

Clanky works well as a controller for repositories running on a remote host.
Use the [Mesh worker guide](docs/mesh-worker.md) for automatic workspaces,
worker enrollment, relay connections, and remote execution. The
[deployment guide](docs/deployment.md) covers HTTPS, reverse proxies, and
Docker persistence.

## Documentation

The [documentation index](docs/README.md) organizes the guides by task:

- [Getting started](docs/getting-started.md)
- [Mac, Tailscale and iPhone everyday-use guide](docs/everyday-use.md)
- [Deployment and configuration](docs/deployment.md)
- [Mesh workers and relays](docs/mesh-worker.md)
- [API reference](docs/API.md)
- [Development](docs/development.md)

## License

[MIT](LICENSE)
