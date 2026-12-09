# lab019-mcp

Open stdio bridge to Lab019's public MCP server (`https://mcp.lab019.ai/<package>`). It only forwards to the server: **no rules and no tool list in the code**. A new remote tool shows up without a new release of this package. The gate, the two-step confirmation, caps, the per-organization limit and the mass-send lock all stay on the server.

Most clients talk streamable HTTP to `mcp.lab019.ai` directly and **do not need** this package. Use it for:

- **Local contact spreadsheets:** `upload_contacts(path)` reads a CSV/XLSX from your computer and uploads it straight to Lab019, keeping thousands of rows out of the model's context.
- **Claude Desktop:** each release attaches a `.mcpb` extension.
- **stdio-only clients.**

## Usage

```bash
LAB019_TOKEN=<personal token> npx lab019-mcp campaigns
```

Configuration in an MCP client (stdio):

```json
{
  "mcpServers": {
    "lab019": {
      "command": "npx",
      "args": ["-y", "lab019-mcp", "campaigns"],
      "env": { "LAB019_TOKEN": "<personal token>" }
    }
  }
}
```

The arguments are the tool packages to forward. Pick the ones you need:

| Package | Address | What it does |
| --- | --- | --- |
| `campaigns` | `https://mcp.lab019.ai/campaigns` | Message dispatches to contact lists and their results: create and validate dispatches, journeys, schedules, the do-not-contact list, blocked leads and reports by period. |
| `builder` | `https://mcp.lab019.ai/builder` | Build and tune the organization's agents: specialists, skills, MCP servers and their credentials, outbound and voice journeys, models and routing profiles. |
| `channels` | `https://mcp.lab019.ai/channels` | Where the agent talks: WhatsApp (numbers, connection, profile), Telegram, site chat, public API, webhooks and your own Twilio account. |
| `voice` | `https://mcp.lab019.ai/voice` | Voice: numbers, outbound calls, WhatsApp calls, call recordings, SIP trunk and the call-me link. |
| `attendance` | `https://mcp.lab019.ai/attendance` | Human support: queue, requests and conversations, team, scheduled callbacks, closing conversations, tagging review and reports by period. |
| `knowledge` | `https://mcp.lab019.ai/knowledge` | What the agent knows: file base, the organization's brain, specialist memory, web search and reading, and the Lab019 manual. |
| `data` | `https://mcp.lab019.ai/data` | The organization's data: collection structure and records, and analysis sources. |
| `content` | `https://mcp.lab019.ai/content` | Content for conversations: artifacts, images, lists and charts. |
| `routines` | `https://mcp.lab019.ai/routines` | What runs on its own: schedules and the Operation inbox. |
| `account` | `https://mcp.lab019.ai/account` | Account administration: members, wallet balance and usage, cost caps, organization secrets, Google and Microsoft connections, child accounts, subscription, audit and data-subject requests. |
| `essentials` | `https://mcp.lab019.ai/essentials` | The basics that support the agent: conversation control, messaging the conversation's contact and utilities. |

The bridge does not decide which packages exist (the list above is only a hint for help and error messages): the server does, so a new package works with no new release of this one. A package the server does not assemble (yet) fails at start with `Unknown package "<name>"` and the known packages. What each package exposes depends on your role in the organization.

**Several packages in one connection:** list them separated by spaces or commas, for example `npx lab019-mcp campaigns builder`. Their tools appear together and each call goes to the package that owns the tool; if two packages list the same tool name, the first package on the command line keeps it. Only tools are combined (prompts and resources are not). Connect only what you will use: every package adds tools the model has to read. A package that fails to list is left out of the list with a warning on stderr (the others keep working); if the token's role does not grant a package, the start says `token does not grant package "<name>"` and, among several, the other packages still start.

- **Login:** `LAB019_TOKEN` (Lab019 personal token). The token is read on every call: revoking it on the platform cuts the bridge on the next call. OAuth login is coming.
- `LAB019_MCP_URL` points the bridge at another server (for example, a local test edge).
- **`upload_contacts`** is only advertised when the package offers the remote `create_contacts_upload` tool. It returns an `upload_id` for the remote tool that creates or validates the dispatch; validation, opt-out and lead blocking stay on the server. Size limit: the lower of the server's limit and 50 MB.
- **Upload safety:** the bridge only reads spreadsheets from allowed folders (default: `~/Downloads`, `~/Documents`, `~/Desktop`; `LAB019_UPLOAD_ROOTS` replaces them, separated by `:`), resolves symbolic links before checking, and only sends them by `PUT` to HTTPS on `lab019.ai`, `*.lab019.ai`, `*.amazonaws.com` or the MCP server itself (`LAB019_UPLOAD_HOSTS` adds hosts, comma-separated). No redirects, no Lab019 token, and only the `Content-Type`, `Content-MD5` and `x-amz-*` headers.
- `LAB019_MCP_URL` must be `https` (`http` only on localhost): the token never travels in clear text.

## Install in your editor

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522lab019%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522lab019-mcp%2522%252C%2522campaigns%2522%255D%252C%2522env%2522%253A%257B%2522LAB019_TOKEN%2522%253A%2522%2524%257Binput%253Alab019_token%257D%2522%257D%252C%2522inputs%2522%253A%255B%257B%2522type%2522%253A%2522promptString%2522%252C%2522id%2522%253A%2522lab019_token%2522%252C%2522description%2522%253A%2522Lab019%2520personal%2520token%2522%252C%2522password%2522%253Atrue%257D%255D%257D) [![Install in Cursor](https://img.shields.io/badge/Cursor-Install_server-000000?style=flat-square)](https://cursor.com/en/install-mcp?name=lab019&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxhYjAxOS1tY3AiLCJjYW1wYWlnbnMiXSwiZW52Ijp7IkxBQjAxOV9UT0tFTiI6IiJ9fQ%3D%3D)

Both buttons register `npx -y lab019-mcp campaigns` (change `campaigns` to another package after installing, or list several). VS Code asks for `LAB019_TOKEN` in a masked prompt and keeps it out of the config file. Cursor has no prompt for secrets: after installing, open the server's settings and paste your token into `LAB019_TOKEN`. The links never contain a token.

## Claude Desktop (.mcpb)

Download `lab019-mcp-<version>.mcpb` from the release, open it with Claude Desktop, and enter the token and the package (optionally, the folders allowed for upload). CI builds the file with `./scripts/pack-mcpb.sh`.

## Claude plugin

This repository is also a Claude plugin and marketplace. It connects Claude to `https://mcp.lab019.ai/` (sign in to Lab019 in the browser, no token to paste) and adds two skills: `build-specialist` and `build-campaign`, which point the agent to the server's `build_specialist` / `build_campaign` prompts and guides.

```
/plugin marketplace add lab019/lab019-mcp
/plugin install lab019@lab019
```

Files: [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json), [`.claude-plugin/marketplace.json`](.claude-plugin/marketplace.json), [`.mcp.json`](.mcp.json), [`skills/`](skills). The skills keep no rules of their own: the server is the source of truth.

## MCP Registry

The server is listed in the official MCP Registry as `io.github.lab019/lab019-mcp` (see [`server.json`](server.json)), now with the remote `https://mcp.lab019.ai/` (streamable HTTP, OAuth) next to the npm bridge. Each release is published to npm and then to the registry by the release workflow, using GitHub Actions OIDC: no secret and no key is stored. The tag, `package.json`, `manifest.json` and `server.json` must carry the same version. `package.json` declares `mcpName`, which the registry checks against the published npm package.

## Development

```bash
npm ci
npm run typecheck && npm test && npm run build
```

Security: see [SECURITY.md](SECURITY.md). License: MIT.
