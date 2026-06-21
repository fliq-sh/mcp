import { describe, expect, it, vi } from "vitest";
import { FliqApiError, FliqClient } from "../src/client.js";

/** Capture every call and reply with a caller-chosen Response. */
function mockFetch(
  reply: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  return vi.fn(
    async (input: string | URL | Request, init?: RequestInit) =>
      reply(String(input), init ?? {}),
  );
}

function client(fetchImpl: ReturnType<typeof mockFetch>, baseUrl = "https://api.fliq.sh") {
  return new FliqClient({
    baseUrl,
    token: "fliq_sk_test",
    fetch: fetchImpl as unknown as typeof fetch,
  });
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(body === undefined ? "" : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("request: URL + query building", () => {
  it("joins baseUrl and path", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ ok: true }));
    await client(fetchImpl).get("/jobs/job_1");
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.fliq.sh/jobs/job_1");
  });

  it("strips trailing slashes from baseUrl", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ ok: true }));
    await client(fetchImpl, "https://api.fliq.sh///").get("/jobs");
    expect(fetchImpl.mock.calls[0][0]).toBe("https://api.fliq.sh/jobs");
  });

  it("serialises query params and skips null/undefined", async () => {
    const fetchImpl = mockFetch(() => jsonResponse([]));
    await client(fetchImpl).get("/jobs", {
      status: "failed",
      limit: 25,
      cursor: undefined,
      flag: false,
      empty: null,
    });
    const url = new URL(String(fetchImpl.mock.calls[0][0]));
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("limit")).toBe("25");
    expect(url.searchParams.get("flag")).toBe("false");
    expect(url.searchParams.has("cursor")).toBe(false);
    expect(url.searchParams.has("empty")).toBe(false);
  });

  it("omits the query string entirely when no params are given", async () => {
    const fetchImpl = mockFetch(() => jsonResponse([]));
    await client(fetchImpl).get("/jobs");
    expect(String(fetchImpl.mock.calls[0][0])).toBe("https://api.fliq.sh/jobs");
  });
});

describe("request: headers + body", () => {
  it("attaches the bearer token to every request", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ ok: true }));
    await client(fetchImpl).get("/jobs");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      "Bearer fliq_sk_test",
    );
  });

  it("serialises a JSON body and sets Content-Type for POST", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ id: "job_1" }, 201));
    await client(fetchImpl).post("/jobs", { url: "https://x.test", method: "POST" });
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(
      "application/json",
    );
    expect(init.body).toBe(JSON.stringify({ url: "https://x.test", method: "POST" }));
  });

  it("sends no body and no Content-Type when none is provided", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ ok: true }));
    await client(fetchImpl).post("/schedules/s_1/pause");
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
  });

  it("routes patch/delete through the right verbs", async () => {
    const fetchImpl = mockFetch(() => new Response(null, { status: 204 }));
    const c = client(fetchImpl);
    await c.patch("/jobs/job_1", { paused: true });
    await c.delete("/jobs/job_1");
    expect((fetchImpl.mock.calls[0][1] as RequestInit).method).toBe("PATCH");
    expect((fetchImpl.mock.calls[1][1] as RequestInit).method).toBe("DELETE");
  });
});

describe("request: response decoding", () => {
  it("parses a JSON body on 2xx", async () => {
    const fetchImpl = mockFetch(() => jsonResponse({ id: "job_1", status: "pending" }));
    const out = await client(fetchImpl).get<{ id: string }>("/jobs/job_1");
    expect(out).toEqual({ id: "job_1", status: "pending" });
  });

  it("returns undefined on 204 No Content", async () => {
    const fetchImpl = mockFetch(() => new Response(null, { status: 204 }));
    const out = await client(fetchImpl).delete("/jobs/job_1");
    expect(out).toBeUndefined();
  });

  it("returns undefined for an empty 200 body", async () => {
    const fetchImpl = mockFetch(() => new Response("", { status: 200 }));
    const out = await client(fetchImpl).post("/schedules/s_1/resume");
    expect(out).toBeUndefined();
  });

  it("returns the raw text when a 2xx body is not JSON", async () => {
    const fetchImpl = mockFetch(
      () => new Response("pong", { status: 200, headers: { "Content-Type": "text/plain" } }),
    );
    const out = await client(fetchImpl).get<string>("/health");
    expect(out).toBe("pong");
  });
});

describe("request: error mapping", () => {
  const cases: Array<[number, RegExp]> = [
    [400, /Bad request \(400\)/],
    [401, /Unauthorized \(401\)/],
    [402, /Out of credits \(402\)/],
    [403, /Forbidden \(403\)/],
    [404, /Not found \(404\)/],
    [409, /Conflict \(409\)/],
    [422, /Unprocessable \(422\)/],
    [429, /Rate limited \(429\)/],
    [500, /Fliq server error \(500\)/],
    [503, /Fliq server error \(503\)/],
    [418, /Fliq API error \(418\)/],
  ];

  for (const [status, pattern] of cases) {
    it(`maps ${status} to a status-aware FliqApiError`, async () => {
      const fetchImpl = mockFetch(
        () => new Response("boom", { status, headers: { "Content-Type": "text/plain" } }),
      );
      try {
        await client(fetchImpl).get("/jobs/x");
        expect.unreachable("should have thrown");
      } catch (err) {
        expect(err).toBeInstanceOf(FliqApiError);
        const e = err as FliqApiError;
        expect(e.status).toBe(status);
        expect(e.body).toBe("boom");
        expect(e.message).toMatch(pattern);
      }
    });
  }

  it("appends a short body to the message but omits very long bodies", async () => {
    const short = mockFetch(() => new Response("nope", { status: 400 }));
    await expect(client(short).get("/x")).rejects.toThrowError(/ — nope$/);

    const long = mockFetch(() => new Response("x".repeat(601), { status: 400 }));
    try {
      await client(long).get("/x");
      expect.unreachable();
    } catch (err) {
      expect((err as FliqApiError).message).not.toMatch(/ — x/);
    }
  });

  it("wraps a network failure as FliqApiError with status 0", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("connection refused");
    });
    try {
      await client(fetchImpl as unknown as ReturnType<typeof mockFetch>).get("/jobs");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FliqApiError);
      const e = err as FliqApiError;
      expect(e.status).toBe(0);
      expect(e.message).toMatch(/Network error reaching Fliq/);
      expect(e.message).toMatch(/connection refused/);
    }
  });
});
