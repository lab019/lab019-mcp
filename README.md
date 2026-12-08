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

The last argument is the tool package: `campaigns` or `builder`.

- **Login:** `LAB019_TOKEN` (Lab019 personal token). The token is read on every call: revoking it on the platform cuts the bridge on the next call. OAuth login is coming.
- `LAB019_MCP_URL` points the bridge at another server (for example, a local test edge).
- **`upload_contacts`** is only advertised when the package offers the remote `create_contacts_upload` tool. It returns an `upload_id` for the remote tool that creates or validates the dispatch; validation, opt-out and lead blocking stay on the server. Size limit: the lower of the server's limit and 50 MB.
- **Upload safety:** the bridge only reads spreadsheets from allowed folders (default: `~/Downloads`, `~/Documents`, `~/Desktop`; `LAB019_UPLOAD_ROOTS` replaces them, separated by `:`), resolves symbolic links before checking, and only sends them by `PUT` to HTTPS on `lab019.ai`, `*.lab019.ai`, `*.amazonaws.com` or the MCP server itself (`LAB019_UPLOAD_HOSTS` adds hosts, comma-separated). No redirects, no Lab019 token, and only the `Content-Type`, `Content-MD5` and `x-amz-*` headers.
- `LAB019_MCP_URL` must be `https` (`http` only on localhost): the token never travels in clear text.

## Install in your editor

[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_server-0098FF?style=flat-square&logo=visualstudiocode&logoColor=white)](https://vscode.dev/redirect?url=vscode%3Amcp%2Finstall%3F%257B%2522name%2522%253A%2522lab019%2522%252C%2522command%2522%253A%2522npx%2522%252C%2522args%2522%253A%255B%2522-y%2522%252C%2522lab019-mcp%2522%252C%2522campaigns%2522%255D%252C%2522env%2522%253A%257B%2522LAB019_TOKEN%2522%253A%2522%2524%257Binput%253Alab019_token%257D%2522%257D%252C%2522inputs%2522%253A%255B%257B%2522type%2522%253A%2522promptString%2522%252C%2522id%2522%253A%2522lab019_token%2522%252C%2522description%2522%253A%2522Lab019%2520personal%2520token%2522%252C%2522password%2522%253Atrue%257D%255D%257D) [![Install in Cursor](https://img.shields.io/badge/Cursor-Install_server-000000?style=flat-square)](https://cursor.com/en/install-mcp?name=lab019&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImxhYjAxOS1tY3AiLCJjYW1wYWlnbnMiXSwiZW52Ijp7IkxBQjAxOV9UT0tFTiI6IiJ9fQ%3D%3D)

Both buttons register `npx -y lab019-mcp campaigns` (swap `campaigns` for `builder` after installing if you need that package). VS Code asks for `LAB019_TOKEN` in a masked prompt and keeps it out of the config file. Cursor has no prompt for secrets: after installing, open the server's settings and paste your token into `LAB019_TOKEN`. The links never contain a token.

## Claude Desktop (.mcpb)

Download `lab019-mcp-<version>.mcpb` from the release, open it with Claude Desktop, and enter the token and the package (optionally, the folders allowed for upload). CI builds the file with `./scripts/pack-mcpb.sh`.

## MCP Registry

The server is listed in the official MCP Registry as `io.github.lab019/lab019-mcp` (see [`server.json`](server.json)). Each release is published to npm and then to the registry by the release workflow, using GitHub Actions OIDC: no secret and no key is stored. The tag, `package.json`, `manifest.json` and `server.json` must carry the same version. `package.json` declares `mcpName`, which the registry checks against the published npm package.

## Development

```bash
npm ci
npm run typecheck && npm test && npm run build
```

Security: see [SECURITY.md](SECURITY.md). License: MIT.
