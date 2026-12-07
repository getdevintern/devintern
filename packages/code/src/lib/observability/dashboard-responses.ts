/**
 * Dashboard API response shape
 *
 * The status/body pair every dashboard JSON handler returns, plus the error
 * responses shared by the run and retry handlers. `dashboard-server.ts`
 * serializes it onto the HTTP response.
 */

export interface ApiResponse {
  status: number;
  body: unknown;
}

export function badRequest(message: string): ApiResponse {
  return { status: 400, body: { error: message } };
}

export function conflict(message: string): ApiResponse {
  return { status: 409, body: { error: message } };
}
