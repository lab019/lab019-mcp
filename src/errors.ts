import { MissingTokenError } from "./auth.js";

export const AUTH_FAILED_MESSAGE =
  "Lab019 session invalid, revoked or expired (HTTP 401): run `npx lab019-mcp login` again (or create a new personal token and update LAB019_TOKEN).";

/** Short, safe message (no token, no signed URL) for an error coming from the remote or the transport. */
export function describeRemoteError(error: unknown): string {
  if (isAuthError(error)) {
    return AUTH_FAILED_MESSAGE;
  }
  const message = error instanceof Error ? error.message : String(error);
  return `Could not reach Lab019: ${message.length > 300 ? `${message.slice(0, 300)}…` : message}`;
}

export function isAuthError(error: unknown): boolean {
  if (error instanceof MissingTokenError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 401) return true; // StreamableHTTPError / McpError from the SDK
  if (typeof code === "number") return false; // JSON-RPC error from the remote that merely mentions 401 in its text
  const message = error instanceof Error ? error.message : String(error);
  return /\b401\b|unauthorized|invalid_token|LAB019_TOKEN/i.test(message);
}
