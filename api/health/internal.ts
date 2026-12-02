/**
 * Route Vercel `/api/health/internal` — diagnostic détaillé **protégé**.
 *
 * Authentification via `MCP_ADMIN_TOKEN`, distinct de `MCP_PUBLIC_READ_TOKEN`.
 *
 * Aucun secret n'est jamais inclus dans le payload de réponse.
 */

import { handleHttpInternalHealthRequest } from "../../dist/runtime/httpHandler.js";

export const config = {
  runtime: "nodejs",
  maxDuration: 5,
};

export default {
  fetch(request: Request): Promise<Response> {
    return handleHttpInternalHealthRequest(request);
  },
};
