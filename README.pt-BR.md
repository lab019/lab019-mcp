# lab019-mcp

[English](README.md)

Ponte stdio aberta para o servidor MCP público do Lab019 (`https://mcp.lab019.ai/<pacote>`). Ela só repassa para o servidor: **nenhuma regra e nenhuma lista de ferramentas no código**. Uma ferramenta nova no servidor aparece sem lançar versão nova deste pacote. O portão, a confirmação em dois passos, o teto, o limite por organização e a trava de envio em massa continuam todos no servidor.

**O que é o Lab019?** Uma plataforma de agentes de IA que atendem os seus clientes no WhatsApp (API oficial da Meta), por voz e telefone e no chat do site, com a sua equipe assumindo na mesma fila quando precisa. **Ainda não tem conta?** [Teste grátis por 14 dias](https://app.lab019.ai/signup?utm_source=github&utm_medium=readme&utm_campaign=mcp) (sem cartão; já vem com um número de WhatsApp e de voz para testar) ou [veja em dois minutos um agente criado a partir do seu site](https://agente-rapido.lab019.chat/?utm_source=github&utm_medium=readme&utm_campaign=mcp).

A maioria dos aplicativos fala HTTP (streamable) direto com `mcp.lab019.ai` e **não precisa** deste pacote. Use-o para:

- **Planilha de contatos no seu computador:** `upload_contacts(caminho)` lê um CSV/XLSX do seu computador e envia direto ao Lab019, sem passar milhares de linhas pelo contexto do modelo.
- **Claude Desktop:** cada versão traz uma extensão `.mcpb` anexada.
- **Aplicativos que só falam stdio.**

## Uso

```bash
npx lab019-mcp login           # uma vez: entra pelo navegador
npx lab019-mcp campaigns       # a ponte (é o comando que o seu aplicativo MCP executa)
```

Configuração em um aplicativo MCP (stdio), depois do `login`:

```json
{
  "mcpServers": {
    "lab019": {
      "command": "npx",
      "args": ["-y", "lab019-mcp", "campaigns"]
    }
  }
}
```

Sem o `login`, um token pessoal também serve: acrescente `"env": { "LAB019_TOKEN": "<token pessoal>" }` a essa configuração.

Os argumentos são os pacotes de ferramentas a repassar. Escolha os que vai usar:

| Pacote | Endereço | O que faz |
| --- | --- | --- |
| `campaigns` | `https://mcp.lab019.ai/campaigns` | Disparos de mensagens para listas de contatos e seus resultados: criar e validar disparos, jornadas, agendamentos, lista de não contatar, leads bloqueados e relatórios por período. |
| `builder` | `https://mcp.lab019.ai/builder` | Montar e ajustar os agentes da organização: especialistas, skills, servidores MCP e suas credenciais, jornadas de saída e de voz, modelos e perfis de roteamento. |
| `channels` | `https://mcp.lab019.ai/channels` | Onde o agente conversa: WhatsApp (números, conexão, perfil), Telegram, chat do site, API pública, webhooks e a sua própria conta Twilio. |
| `attendance` | `https://mcp.lab019.ai/attendance` | Atendimento humano: fila, pedidos e conversas, equipe, retornos agendados, encerramento de conversas, revisão de etiquetas e relatórios por período. |
| `knowledge` | `https://mcp.lab019.ai/knowledge` | O que o agente sabe: base de arquivos, o cérebro da organização, memória do especialista, busca e leitura na web e o manual do Lab019. |
| `data` | `https://mcp.lab019.ai/data` | Os dados da organização: estrutura e registros das coleções e fontes de análise. |
| `content` | `https://mcp.lab019.ai/content` | Conteúdo para as conversas: artefatos e conversão de arquivos. |
| `routines` | `https://mcp.lab019.ai/routines` | O que roda sozinho: agendamentos e a caixa de entrada da Operação. |
| `account` | `https://mcp.lab019.ai/account` | Administração da conta: membros, saldo e uso, tetos de custo, segredos da organização, conexões Google e Microsoft, contas filhas, assinatura, auditoria e pedidos de titulares de dados. |
| `essentials` | `https://mcp.lab019.ai/essentials` | O básico que sustenta o agente: controle da conversa, mensagem ao contato da conversa e utilidades. |

Os outros pacotes são de instalação manual e não são oferecidos aqui; veja o manual do Lab019.

A ponte não decide quais pacotes existem (a lista acima é só uma dica para a ajuda e para as mensagens de erro): quem decide é o servidor, então um pacote novo funciona sem versão nova deste. O que cada pacote oferece depende do seu papel na organização.

**Vários pacotes em uma conexão:** liste-os separados por espaço ou vírgula, por exemplo `npx lab019-mcp campaigns builder`. As ferramentas aparecem juntas e cada chamada vai ao pacote dono da ferramenta; se dois pacotes tiverem uma ferramenta com o mesmo nome, vale o primeiro da linha de comando. Só as ferramentas são combinadas (prompts e recursos não). Conecte só o que vai usar: cada pacote acrescenta ferramentas que o modelo precisa ler.

## Entrar (login)

Há duas formas, e `LAB019_TOKEN` vale primeiro quando existir.

- **`npx lab019-mcp login`** (recomendado): OAuth 2.1 com PKCE no navegador, no mesmo servidor de login do conector do Lab019. A senha é digitada na página do Lab019, nunca neste programa. A sessão é renovada sozinha (o token de renovação gira a cada uso) e guardada no **chaveiro do sistema** (Keychain no macOS, Gerenciador de Credenciais no Windows, Secret Service no Linux).
- **Sem chaveiro** (Linux sem interface, contêiner): a sessão fica em um **arquivo** com permissão `0600` em `~/.config/lab019-mcp/credentials.json` (`%APPDATA%\lab019-mcp` no Windows; `LAB019_CONFIG_DIR` muda a pasta), e o `login` avisa que foi para o arquivo. É um arquivo comum: quem lê os seus arquivos lê a sessão. `LAB019_CREDENTIALS=file` força o arquivo.
- **`LAB019_TOKEN`** (token pessoal do Lab019), lido a cada chamada: revogá-lo na plataforma corta a ponte na chamada seguinte.
- `npx lab019-mcp status` mostra se você está conectado e até quando (nunca o token). `npx lab019-mcp logout` apaga a sessão salva neste computador (o cliente de login registrado no servidor, que não guarda segredo, fica em `client.json` ao lado e é reaproveitado, então logins repetidos não deixam um cliente novo cada; o endereço de retorno usa a porta local fixa 53682, e uma porta livre com novo registro quando ela está ocupada); para cortar o acesso também na plataforma, revogue a conexão na sua conta do Lab019.
- **Terminal sem navegador** (SSH, contêiner): `npx lab019-mcp login --no-browser` imprime um endereço. Abra-o em qualquer aparelho, entre e aprove; o navegador vai tentar abrir `http://127.0.0.1:53682/callback?...` e mostrar uma página de erro, o que é esperado. Copie esse endereço inteiro da barra de endereços (ou só o valor depois de `code=`) e cole no terminal. O servidor de login do Lab019 não oferece o código de dispositivo da RFC 8628; este é o substituto.

Outras opções:

- `LAB019_MCP_URL` aponta a ponte para outro servidor (por exemplo, uma borda local de testes). Precisa ser `https` (`http` só em localhost): o token nunca viaja em texto aberto.
- **`upload_contacts`** só é oferecida quando o pacote tem a ferramenta remota `create_contacts_upload`. Ela devolve um `upload_id` para a ferramenta remota que cria ou valida o disparo; a validação, o "não contatar" e o bloqueio de leads continuam no servidor. Limite de tamanho: o menor entre o do servidor e 50 MB.
- **Segurança do envio:** a ponte só lê planilhas das pastas liberadas (padrão: `~/Downloads`, `~/Documents`, `~/Desktop`; `LAB019_UPLOAD_ROOTS` as substitui, separadas por `:`), resolve links simbólicos antes de conferir e só envia por `PUT` para HTTPS em `lab019.ai`, `*.lab019.ai`, `*.amazonaws.com` ou o próprio servidor MCP (`LAB019_UPLOAD_HOSTS` acrescenta hosts, separados por vírgula). Sem redirecionamentos, sem o token do Lab019, e só os cabeçalhos `Content-Type`, `Content-MD5` e `x-amz-*`.

## Instalar no editor

Com o `npx lab019-mcp login` feito, nenhum dos dois precisa de token. Os botões do [README em inglês](README.md#install-in-your-editor) registram `npx -y lab019-mcp campaigns` no VS Code e no Cursor (troque `campaigns` por outro pacote depois de instalar, ou liste vários). Sem o `login`, o VS Code pede o `LAB019_TOKEN` em um campo mascarado e o mantém fora do arquivo de configuração; o Cursor não tem campo para segredos: abra as configurações do servidor e cole o token em `LAB019_TOKEN`. Os links nunca contêm token.

## Claude Desktop (.mcpb)

Baixe o `lab019-mcp-<versão>.mcpb` da página de versões e abra com o Claude Desktop. Rode `npx lab019-mcp login` uma vez em um terminal (a extensão lê a sessão do chaveiro do sistema) ou cole um token pessoal nas configurações da extensão; depois escolha o pacote (e, se quiser, as pastas liberadas para envio). A extensão leva a biblioteca do chaveiro para macOS e Windows; o CI gera o arquivo com `./scripts/pack-mcpb.sh`.

## MCP Registry

O servidor está listado no MCP Registry oficial como `io.github.lab019/lab019-mcp` (veja [`server.json`](server.json)). Cada versão é publicada no npm e depois no registry pelo fluxo de release, com OIDC do GitHub Actions: nenhum segredo e nenhuma chave guardados. A tag, o `package.json`, o `manifest.json` e o `server.json` precisam ter a mesma versão.

## Desenvolvimento

```bash
npm ci
npm run typecheck && npm test && npm run build
```

Segurança: veja [SECURITY.md](SECURITY.md). Licença: MIT.
