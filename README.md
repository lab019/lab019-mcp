# lab019-mcp

**pt-BR** · [English below](#english)

Ponte stdio aberta para o MCP público do Lab019 (`https://mcp.lab019.ai/<pacote>`). Ela repassa tudo ao servidor: **não tem regra nem lista de ferramentas no código**. Uma ferramenta nova no servidor aparece sem nova versão do pacote. O portão, a confirmação em dois passos, os tetos, o limite por organização e a trava de envio em massa continuam no servidor.

Quase todos os clientes falam HTTP remoto direto com `mcp.lab019.ai` e **não precisam** deste pacote. Use-o para:

- **Planilha local de contatos:** `upload_contacts(caminho)` lê um CSV/XLSX do seu computador e o envia direto ao Lab019, sem passar milhares de linhas pelo modelo.
- **Claude Desktop:** o `.mcpb` de cada release instala a extensão.
- **Clientes só stdio.**

## Uso

```bash
LAB019_TOKEN=<token pessoal> npx lab019-mcp campanhas
```

Configuração em um cliente MCP (stdio):

```json
{
  "mcpServers": {
    "lab019": {
      "command": "npx",
      "args": ["-y", "lab019-mcp", "campanhas"],
      "env": { "LAB019_TOKEN": "<token pessoal>" }
    }
  }
}
```

- **Login:** `LAB019_TOKEN` (token pessoal do Lab019). O token é lido a cada chamada: revogá-lo na plataforma corta a ponte na chamada seguinte. Login por OAuth virá em seguida.
- `LAB019_MCP_URL` troca o servidor (por exemplo, uma borda local de testes).
- **`upload_contacts`** só aparece quando o pacote oferece a ferramenta remota `create_contacts_upload`. Devolve um `upload_id` para o `create_outbound_dispatch`; validação, opt-out e bloqueio de leads são do servidor. Limite de tamanho: o menor entre o do servidor e 50 MB.

## Claude Desktop (.mcpb)

Baixe o `lab019-mcp-<versão>.mcpb` do release, abra com o Claude Desktop, informe o token e o pacote. O arquivo é gerado no CI por `./scripts/pack-mcpb.sh`.

## Desenvolvimento

```bash
npm ci
npm run typecheck && npm test && npm run build
```

Segurança: veja [SECURITY.md](SECURITY.md). Licença: MIT.

---

## English

Open stdio bridge to Lab019's public MCP (`https://mcp.lab019.ai/<package>`). It only forwards to the server: **no rules and no tool list in the code**. A new remote tool shows up without a new release. The gate, the two-step confirmation, caps, per-organization limit and the mass-send lock all stay on the server.

Most clients talk streamable HTTP to `mcp.lab019.ai` directly and do not need this package. Use it for:

- **Local contact spreadsheets:** `upload_contacts(path)` reads a local CSV/XLSX and uploads it straight to Lab019, keeping thousands of rows out of the model's context.
- **Claude Desktop:** each release attaches a `.mcpb` extension.
- **stdio-only clients.**

```bash
LAB019_TOKEN=<personal token> npx lab019-mcp campanhas
```

- **Login:** `LAB019_TOKEN` (Lab019 personal token), read on every call: revoking it on the platform cuts the bridge on the next call. OAuth login is coming.
- `LAB019_MCP_URL` points the bridge at another server (e.g. a local test edge).
- **`upload_contacts`** is only advertised when the package offers the remote `create_contacts_upload` tool. It returns an `upload_id` for `create_outbound_dispatch`; validation, opt-out and lead blocking stay on the server. Size limit: the lower of the server's and 50 MB.

Security: see [SECURITY.md](SECURITY.md). License: MIT.
