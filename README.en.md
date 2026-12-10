<p align="center">
  <img src="assets/banner.png" alt="Company OS Starter: a shared layer of knowledge, skills and agents for a company" width="100%">
</p>

[Русская версия](README.md)

Company OS Starter is a template and a step-by-step guide for your AI agent. The agent builds a shared layer in your company: a knowledge base, a gateway with roles, department skills and cloud agents. Employees stay in their own Claude, ChatGPT, Claude Code and Codex.

> [AGENTS.md](AGENTS.md), the templates and the docs are in Russian, and so are the diagram labels. Your agent can still follow them and talk to you in English.

## Give it to your agent

Clone the repository, open the folder in Claude Code or Codex, and paste this prompt:

```text
Read AGENTS.md and build Company OS for our company. Start with the interview.
```

The agent asks questions about your company and builds the system in stages. You do the secrets, DNS and the sign-in app yourself. The agent tells you when and what.

## Try it in two minutes

No agent and no external accounts. You need Node.js 24 and git.

```bash
git clone https://github.com/ilyaberdysh/company-os-starter && cd company-os-starter
./scripts/demo.sh
```

The script builds the gateway, creates a demo knowledge base and skills from the templates, issues a one-day token for Anna and calls `whoami`, `brain_search`, `open` and a `brain_write` preview. The gateway keeps running on `http://localhost:3000`. At the end the script prints the command that connects Claude Code to it. The token lives in a file: do not paste it into a chat.

## Three principles

1. Knowledge stays separate from the model. It lives in git as Markdown. You can change the model or the client, and the knowledge stays in place.
2. Skills and agents serve all departments, and roles control access. Department skills live in one repository and reach employees through the gateway. Cloud agents work under their own roles.
3. The company keeps its secrets and permissions. Employees sign in with the company SSO. Only the gateway holds service keys, so the model never sees them. The gateway logs every call.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="Diagram: employees and cloud agents connect to the gateway. The gateway checks sign-in and role, writes the log and holds the keys. Behind the gateway are the knowledge base, department skills and external services." src="assets/architecture-light.svg">
</picture>

A request goes like this:

1. An employee gives a task to the agent in their client.
2. The agent gets the rules, the skill catalog for its role and six tools from the gateway. If a skill fits, the agent opens it through `open`. The other tools are called through `run`.
3. The agent searches the knowledge base through the gateway. The gateway returns only the notes that the role can read.
4. If the agent needs a CRM or another service, it calls a gateway tool. The gateway adds the key and returns the needed fields.
5. If the agent wants to save new knowledge, the gateway shows one summary for all edits of the call and issues one code. The write happens as one commit after a person says "yes".

## What is inside

| Folder | Contents |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Guide for the agent: an interview and six stages with checks |
| [gateway/](gateway/) | Working gateway: MCP over HTTP (six tools, the rest through `run`), SSO and tokens, roles, writes with one confirmation, skills, call log, agent shelf, adapter example. Tests and a Dockerfile |
| [gateway/dev/](gateway/dev/) | Local OIDC mock: test sign-in without Google |
| [templates/brain/](templates/brain/) | Knowledge base template: rules, roles, people, note schema, linter, example department notes |
| [scripts/demo.sh](scripts/demo.sh) | One-command local demo: gateway, demo knowledge base, token, check calls |
| [templates/skills/](templates/skills/) | Skills repository template: rules for the agent and three example skills |
| [agents/](agents/) | Cloud agents: connection, writes without a person through an observer, example code and a network with an allowlist |
| [docs/connect-clients.md](docs/connect-clients.md) | How to connect: one sign-in path for employees (the Claude connector, four steps), other clients for developers |
| [docs/context-map.md](docs/context-map.md) | Context map: what the agent gets from the gateway, limits and sizes |
| [docs/deploy.md](docs/deploy.md) | Deploy: auto-deploy on a push webhook from the platform's GitHub App, checks in GitHub Actions |

## Build stages

The agent follows the stages in [AGENTS.md](AGENTS.md) and runs a readiness check after each one.

| Stage | Result |
| --- | --- |
| [0. Interview](AGENTS.md#этап-0-интервью) | A plan with answers about the company, departments and systems |
| [1. Knowledge base](AGENTS.md#этап-1-база-знаний) | A private repository with roles, people and first notes |
| [2. Gateway](AGENTS.md#этап-2-шлюз) | The gateway runs on a server over HTTPS with SSO sign-in |
| [3. Roles](AGENTS.md#этап-3-роли) | Each role sees and changes only its own data |
| [4. Client connection](AGENTS.md#этап-4-подключение-клиентов) | Employees use the gateway in their own clients |
| [5. Skills](AGENTS.md#этап-5-скиллы) | Department skills reach people through the gateway by role |
| [6. Cloud agents](AGENTS.md#этап-6-облачные-агенты) | Agents work under their own roles and reach data through the gateway |

Stages 0–2 are enough for a first evening. You run the gateway locally and connect your own Claude Code or Codex with a personal token.

## Requirements

- Claude Code, Codex, or another agent that reads files and runs terminal commands.
- Git and an account on GitHub, GitLab or another git host. You need two private repositories: the knowledge base and the skills.
- Node.js 24 and npm for the gateway. Docker to build the image.
- Python 3 for the knowledge base linter. The agent installs PyYAML in a virtual environment.
- For the whole team: a server or hosting with Docker and a persistent disk, and a domain with HTTPS.
- The company SSO: Google Workspace, Microsoft Entra ID, Okta, Keycloak or another OIDC provider.

## Security

- Service keys exist only in the gateway environment. They are not in repositories, skills or chats.
- The agent never asks you to paste a secret in the chat. A person enters secrets in the hosting panel or in a terminal.
- Only a PR can delete or rename a note.
- The write confirmation code prevents accidental writes. It does not prove that a person said "yes", because the model sees the code. The code lives 10 minutes, works once and is bound to the author, the file, the file version and the edit. For writes without a person, use the signature of a trusted code. See [agents/observer-pattern.md](agents/observer-pattern.md).

## License

[MIT](LICENSE). Copyright (c) 2026 Ilya Berdysh (Илья Бердыш).

## Author

Ilya Berdysh. Telegram channel: [t.me/neiroberdysh](https://t.me/neiroberdysh). The template comes from [mymeet](https://mymeet.ai).
