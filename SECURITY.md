# Security

## Reporting a vulnerability

Do not open a public issue. Use "Report a vulnerability" in this repository's Security tab (GitHub private advisory) and include reproduction steps.

## What happens to your token

- The package reads `LAB019_TOKEN` from the environment **on every call** (it wins when set) and sends it only as `Authorization: Bearer` to `https://mcp.lab019.ai` (or to the address in `LAB019_MCP_URL`, which is the configuring user's choice).
- `lab019-mcp login` signs in with OAuth 2.1 and PKCE (S256) in the browser, on Lab019's own sign-in server, found by discovery from the MCP server. The password is typed on that page and never passes through this program. The loopback listener binds only to `127.0.0.1`, accepts one `state`-checked callback and closes. The authorization code and the PKCE verifier go only to the issuer's token endpoint.
- The session (access and refresh token) is stored in the **system keychain** through `@napi-rs/keyring`. Without a keychain it goes to a file with mode `0600` in the user's config folder, and `login` says so; that file is plain text, so anyone who can read your files can read the session. `lab019-mcp logout` deletes it. The sign-in client the server registered (public, no secret) stays in `client.json` in the same folder and is reused by the next login; the server is asked to register a new one only when it no longer knows it. The refresh token rotates on every renewal.
- The program never writes a token to a log or to an error message. Diagnostics go to stderr, never to the protocol's stdout.
- There are no rules, tool list or confirmations in the package: the gate, the two-step confirmation, limits and locks all live on the server. Revoking the token on the platform cuts the bridge on the next call.
- `upload_contacts` reads a `.csv`/`.xlsx` file that the user pointed to and sends it to a signed URL returned by Lab019 (HTTPS; `http` only on localhost). The Lab019 token does **not** travel with that upload. The spreadsheet content never passes through the model.
- Each release is published to npm with provenance (OIDC).
