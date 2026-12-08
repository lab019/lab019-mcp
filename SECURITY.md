# Segurança / Security

## Reportar uma vulnerabilidade / Reporting

Não abra issue pública. Use "Report a vulnerability" na aba Security deste repositório (aviso privado do GitHub), com os passos para reproduzir.
Do not open a public issue: use "Report a vulnerability" in this repository's Security tab (GitHub private advisory) with reproduction steps.

## O que o pacote faz com o seu token / What happens to your token

- Lê `LAB019_TOKEN` do ambiente **a cada chamada** e o envia só como `Authorization: Bearer` para `https://mcp.lab019.ai` (ou para o endereço de `LAB019_MCP_URL`, que é de quem configura).
- Não grava o token em disco, em log nem em mensagem de erro. Diagnósticos vão para o stderr, nunca para o stdout do protocolo.
- Não há regra, lista de ferramentas nem confirmação no pacote: o portão, a confirmação em dois passos, os limites e as travas ficam no servidor. Revogar o token na plataforma corta a ponte na chamada seguinte.
- `upload_contacts` lê um arquivo `.csv`/`.xlsx` que a pessoa indicou e o envia a uma URL assinada devolvida pelo Lab019 (HTTPS; `http` só em localhost). O token do Lab019 **não** acompanha esse envio. O conteúdo da planilha não passa pelo modelo.
- Cada release é publicado no npm com proveniência (OIDC).
