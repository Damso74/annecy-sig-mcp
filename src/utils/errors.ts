export type ErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "ARCGIS_ERROR"
  | "INTERNAL_ERROR";

export const errorMessages: Record<ErrorCode, string> = {
  VALIDATION_ERROR: "Paramètres invalides. Vérifiez les champs requis, leurs types et les valeurs acceptées.",
  NOT_FOUND: "Ressource introuvable.",
  FORBIDDEN: "Accès refusé.",
  ARCGIS_ERROR: "Le service ArcGIS n’a pas pu répondre. Réessayez dans quelques instants.",
  INTERNAL_ERROR: "Erreur interne du serveur MCP.",
};

export function errorCode(error: unknown): ErrorCode {
  return isAppError(error) ? error.code : "INTERNAL_ERROR";
}

export function toolErrorCode(result: object): ErrorCode {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  try {
    const code: unknown = JSON.parse(content?.[0]?.text ?? "").error?.code;
    if (typeof code === "string" && Object.hasOwn(errorMessages, code)) return code as ErrorCode;
  } catch {
    // Les erreurs de validation du SDK utilisent du texte simple.
  }
  return "VALIDATION_ERROR";
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: Record<string, unknown>;
  readonly hint?: string;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown>; hint?: string },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.details = options?.details;
    this.hint = options?.hint;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      ...(this.hint ? { hint: this.hint } : {}),
    };
  }
}

export function isAppError(e: unknown): e is AppError {
  return e instanceof AppError;
}
