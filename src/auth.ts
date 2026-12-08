/**
 * Fonte do token do Lab019. A ponte pergunta a cada chamada HTTP (nunca guarda em memória),
 * então revogar o token na plataforma corta a ponte na chamada seguinte e uma fonte nova
 * (OAuth, chaveiro) entra aqui sem mexer no resto.
 */
export interface TokenProvider {
  /** Token pessoal ou de acesso vigente; `undefined` se não há login. */
  getToken(): Promise<string | undefined> | string | undefined;
}

export class MissingTokenError extends Error {
  constructor() {
    super(
      "Sem login do Lab019: defina LAB019_TOKEN com o token pessoal do MCP, criado na sua conta do Lab019.",
    );
    this.name = "MissingTokenError";
  }
}

/** Login por `LAB019_TOKEN` (token pessoal da fase 1), lido do ambiente a cada uso. */
export function envTokenProvider(env: NodeJS.ProcessEnv = process.env): TokenProvider {
  return {
    getToken: () => {
      const value = env.LAB019_TOKEN?.trim();
      return value ? value : undefined;
    },
  };
}
