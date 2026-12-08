# Security

## Reporting a vulnerability

Do not open a public issue. Use "Report a vulnerability" in this repository's Security tab (GitHub private advisory) and include reproduction steps.

## What happens to your token

- The package reads `LAB019_TOKEN` from the environment **on every call** and sends it only as `Authorization: Bearer` to `https://mcp.lab019.ai` (or to the address in `LAB019_MCP_URL`, which is the configuring user's choice).
- It never writes the token to disk, to a log or to an error message. Diagnostics go to stderr, never to the protocol's stdout.
- There are no rules, tool list or confirmations in the package: the gate, the two-step confirmation, limits and locks all live on the server. Revoking the token on the platform cuts the bridge on the next call.
- `upload_contacts` reads a `.csv`/`.xlsx` file that the user pointed to and sends it to a signed URL returned by Lab019 (HTTPS; `http` only on localhost). The Lab019 token does **not** travel with that upload. The spreadsheet content never passes through the model.
- Each release is published to npm with provenance (OIDC).
