import { MissingTokenError } from "./auth.js";

/** Mensagem curta e segura (sem token, sem URL assinada) para um erro vindo do remoto ou do transporte. */
export function describeRemoteError(error: unknown): string {
  if (isAuthError(error)) {
    return "Token do Lab019 inválido, revogado ou ausente (HTTP 401): gere um novo token pessoal e atualize LAB019_TOKEN.";
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Não consegui falar com o Lab019: ${message.length > 300 ? `${message.slice(0, 300)}…` : message}`;
}

export function isAuthError(error: unknown): boolean {
  if (error instanceof MissingTokenError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 401) return true; // StreamableHTTPError / McpError do SDK
  if (typeof code === "number") return false; // erro JSON-RPC do remoto que só cita 401 no texto
  const message = error instanceof Error ? error.message : String(error);
  return /\b401\b|unauthorized|invalid_token|LAB019_TOKEN/i.test(message);
}
