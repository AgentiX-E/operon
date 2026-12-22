// Shared coded errors for the gateway modules.

export interface CodedError extends Error {
  code: string;
}

export function gatewayError(
  code: string,
  message: string,
  detail: Record<string, unknown> = {},
): CodedError {
  return Object.assign(new Error(message), { code, ...detail });
}
