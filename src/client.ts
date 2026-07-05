// Thin Fliq REST client. Attaches the fliq_sk_* bearer token to every request,
// builds query strings, and turns non-2xx responses into FliqApiError with a
// human-readable, status-aware message (402 = out of credits, 409 = not
// replayable, 401 = bad token, etc.). Mirrors frontend/src/lib/api.ts shapes.

export class FliqApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, body: string, message: string) {
    super(message);
    this.name = "FliqApiError";
    this.status = status;
    this.body = body;
  }
}

export interface FliqClientConfig {
  /** Base URL, e.g. https://api.fliq.sh (no trailing slash). */
  baseUrl: string;
  /** A fliq_sk_* API token. */
  token: string;
}

type QueryParams = Record<string, string | number | boolean | undefined | null>;

// The fliq_sk_* bearer token is attached to every request, so refuse to send it
// over plaintext HTTP. https is required; http is tolerated only for a local
// loopback host (self-hosting / dev), never for a remote base URL.
function assertSecureBaseUrl(baseUrl: string): void {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid FLIQ_API_URL: ${baseUrl}`);
  }
  if (u.protocol === "https:") return;
  const isLoopback =
    u.hostname === "localhost" ||
    u.hostname === "127.0.0.1" ||
    u.hostname === "[::1]" ||
    u.hostname === "::1";
  if (u.protocol === "http:" && isLoopback) return;
  throw new Error(
    `Refusing to send the Fliq API token over an insecure URL (${baseUrl}). ` +
      `Use https:// (http:// is allowed only for localhost).`,
  );
}

function buildQuery(params?: QueryParams): string {
  if (!params) return "";
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

// Map a status code to an actionable explanation. Falls back to the raw body.
function explain(status: number, body: string): string {
  const detail = body && body.length <= 600 ? ` — ${body}` : "";
  switch (status) {
    case 400:
      return `Bad request (400): the API rejected the input${detail}`;
    case 401:
      return `Unauthorized (401): the FLIQ_API_TOKEN is missing, invalid, or revoked${detail}`;
    case 402:
      return `Out of credits (402): top up your Fliq balance to schedule more executions${detail}`;
    case 403:
      return `Forbidden (403): this token is not allowed to perform that action${detail}`;
    case 404:
      return `Not found (404): no such resource for this account${detail}`;
    case 409:
      return `Conflict (409): the resource is not in a replayable/valid state (e.g. job is not failed, or a duplicate idempotency key)${detail}`;
    case 422:
      return `Unprocessable (422): the request was well-formed but semantically invalid${detail}`;
    case 429:
      return `Rate limited (429): too many requests, slow down and retry${detail}`;
    default:
      if (status >= 500) return `Fliq server error (${status}): try again shortly${detail}`;
      return `Fliq API error (${status})${detail}`;
  }
}

export class FliqClient {
  private readonly baseUrl: string;
  private readonly token: string;

  constructor(config: FliqClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.token = config.token;
    assertSecureBaseUrl(this.baseUrl);
  }

  async request<T>(
    method: string,
    path: string,
    opts: { query?: QueryParams; body?: unknown } = {},
  ): Promise<T> {
    const url = `${this.baseUrl}${path}${buildQuery(opts.query)}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    let bodyInit: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      bodyInit = JSON.stringify(opts.body);
    }

    let res: Response;
    try {
      res = await fetch(url, { method, headers, body: bodyInit });
    } catch (err) {
      throw new FliqApiError(
        0,
        String(err),
        `Network error reaching Fliq at ${this.baseUrl}: ${(err as Error).message}`,
      );
    }

    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new FliqApiError(res.status, text, explain(res.status, text));
    }

    if (res.status === 204) return undefined as T;
    const text = await res.text();
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as unknown as T;
    }
  }

  get<T>(path: string, query?: QueryParams) {
    return this.request<T>("GET", path, { query });
  }
  post<T>(path: string, body?: unknown) {
    return this.request<T>("POST", path, { body });
  }
  patch<T>(path: string, body?: unknown) {
    return this.request<T>("PATCH", path, { body });
  }
  delete<T>(path: string) {
    return this.request<T>("DELETE", path);
  }
}
