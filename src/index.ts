#!/usr/bin/env node
// Fliq MCP server (stdio).
//
// Wraps the Fliq REST API (https://api.fliq.sh) as Model Context Protocol tools
// so any MCP-capable agent (Claude Desktop, Claude Code, Cursor, …) can schedule
// and manage HTTP jobs, schedules, buffers, alert channels, and inspect
// usage/billing — using a fliq_sk_* API token.
//
// Config (env):
//   FLIQ_API_URL    base URL (default https://api.fliq.sh)
//   FLIQ_API_TOKEN  required — your fliq_sk_* token
//
// Each tool maps to exactly one REST call. Shapes mirror the canonical client in
// fliq/frontend/src/lib/api.ts.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FliqApiError, FliqClient } from "./client.js";

// ─── Config ──────────────────────────────────────────────────────────────────

const FLIQ_API_URL = process.env.FLIQ_API_URL ?? "https://api.fliq.sh";
const FLIQ_API_TOKEN = process.env.FLIQ_API_TOKEN;

if (!FLIQ_API_TOKEN) {
  process.stderr.write(
    "fliq-mcp: FLIQ_API_TOKEN is required (a fliq_sk_* token). " +
      "Set it in your MCP client config and restart.\n",
  );
  process.exit(1);
}

const client = new FliqClient({ baseUrl: FLIQ_API_URL, token: FLIQ_API_TOKEN });

const server = new McpServer({
  name: "fliq-mcp",
  version: "0.1.0",
});

// ─── Shared schema fragments ──────────────────────────────────────────────────

const httpMethod = z
  .enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"])
  .describe("HTTP method Fliq will use when calling the target URL.");

const headers = z
  .record(z.string())
  .describe("Optional HTTP headers to send with the request, as a JSON object.");

const backoff = z
  .enum(["exponential", "linear"])
  .describe("Retry backoff strategy between attempts.");

// Run a tool handler, serialise the JSON result as text content, and map
// FliqApiError (and anything else) to an MCP tool error with a clear message.
async function run<T>(fn: () => Promise<T>) {
  try {
    const data = await fn();
    const text =
      data === undefined ? "OK (no content)" : JSON.stringify(data, null, 2);
    return { content: [{ type: "text" as const, text }] };
  } catch (err) {
    const message =
      err instanceof FliqApiError ? err.message : (err as Error).message;
    return {
      isError: true,
      content: [{ type: "text" as const, text: message }],
    };
  }
}

// ─── Jobs ─────────────────────────────────────────────────────────────────────

server.registerTool(
  "schedule_job",
  {
    title: "Schedule a job",
    description:
      "Schedule a one-off HTTP job: Fliq will call `url` with `method`/`headers`/`body` " +
      "at `scheduled_at` (RFC3339 UTC), retrying on failure. Returns the new job id. " +
      "Each attempt (including retries) costs one credit; 402 means out of credits.",
    inputSchema: {
      url: z.string().url().describe("Target URL Fliq will call."),
      method: httpMethod.default("POST"),
      scheduled_at: z
        .string()
        .describe("When to fire, RFC3339 UTC, e.g. 2026-01-01T12:00:00Z."),
      headers: headers.optional(),
      body: z.string().optional().describe("Request body (raw string, e.g. JSON)."),
      max_retries: z.number().int().min(0).optional().describe("Max retry attempts."),
      timeout_seconds: z.number().int().min(1).optional().describe("Per-attempt timeout."),
      idempotency_key: z
        .string()
        .optional()
        .describe("Dedupe key; a repeat with the same key (per user) is rejected."),
      backoff: backoff.optional(),
      webhook_url: z
        .string()
        .url()
        .optional()
        .describe("Optional URL notified with the execution result."),
      webhook_headers: headers.optional(),
    },
  },
  async (input) => run(() => client.post("/jobs", input)),
);

server.registerTool(
  "get_job",
  {
    title: "Get a job",
    description: "Fetch a single job by id, including status and execution timestamps.",
    inputSchema: { id: z.string().describe("Job id.") },
  },
  async ({ id }) => run(() => client.get(`/jobs/${encodeURIComponent(id)}`)),
);

server.registerTool(
  "list_jobs",
  {
    title: "List jobs",
    description:
      "List jobs (newest first), optionally filtered by status. Cursor-paginated: " +
      "pass the returned `next_cursor` to get the next page.",
    inputSchema: {
      status: z
        .enum(["pending", "running", "completed", "failed", "cancelled"])
        .optional()
        .describe("Filter by job status."),
      cursor: z.string().optional().describe("Pagination cursor from a previous call."),
      limit: z.number().int().min(1).max(100).optional().describe("Page size."),
    },
  },
  async (input) => run(() => client.get("/jobs", input)),
);

server.registerTool(
  "cancel_job",
  {
    title: "Cancel a job",
    description: "Cancel a pending job by id. Returns no content on success.",
    inputSchema: { id: z.string().describe("Job id to cancel.") },
  },
  async ({ id }) => run(() => client.delete(`/jobs/${encodeURIComponent(id)}`)),
);

server.registerTool(
  "replay_job",
  {
    title: "Replay a failed job",
    description:
      "Re-run a permanently-failed job. Clones it into a fresh pending job (passes the " +
      "same credit gate as scheduling). 409 if the job is not in a failed state; 402 if " +
      "out of credits.",
    inputSchema: { id: z.string().describe("Failed job id to replay.") },
  },
  async ({ id }) => run(() => client.post(`/jobs/${encodeURIComponent(id)}/replay`)),
);

server.registerTool(
  "list_job_attempts",
  {
    title: "List job attempts",
    description:
      "List every execution attempt for a job (status code, error, timing). An attempt " +
      "with completed_at = null means a worker died mid-execution.",
    inputSchema: { id: z.string().describe("Job id.") },
  },
  async ({ id }) => run(() => client.get(`/jobs/${encodeURIComponent(id)}/attempts`)),
);

// ─── Schedules ──────────────────────────────────────────────────────────────

server.registerTool(
  "create_schedule",
  {
    title: "Create a recurring schedule",
    description:
      "Create a recurring (cron) schedule: Fliq fires the HTTP request on every tick of " +
      "`cron_expr`. Returns the new schedule.",
    inputSchema: {
      name: z.string().describe("Human-readable schedule name."),
      cron_expr: z.string().describe("Cron expression, e.g. '0 * * * *' for hourly."),
      url: z.string().url().describe("Target URL Fliq will call each tick."),
      method: httpMethod.optional(),
      headers: headers.optional(),
      body: z.string().optional().describe("Request body sent each tick."),
      max_retries: z.number().int().min(0).optional(),
      timeout_seconds: z.number().int().min(1).optional(),
      backoff: backoff.optional(),
      webhook_url: z.string().url().optional(),
      webhook_headers: headers.optional(),
    },
  },
  async (input) => run(() => client.post("/schedules", input)),
);

server.registerTool(
  "list_schedules",
  {
    title: "List schedules",
    description: "List recurring schedules. Cursor-paginated via `next_cursor`.",
    inputSchema: {
      cursor: z.string().optional().describe("Pagination cursor."),
      limit: z.number().int().min(1).max(100).optional().describe("Page size."),
    },
  },
  async (input) => run(() => client.get("/schedules", input)),
);

server.registerTool(
  "pause_schedule",
  {
    title: "Pause a schedule",
    description: "Pause a schedule so it stops firing until resumed. No content on success.",
    inputSchema: { id: z.string().describe("Schedule id to pause.") },
  },
  async ({ id }) => run(() => client.post(`/schedules/${encodeURIComponent(id)}/pause`)),
);

server.registerTool(
  "resume_schedule",
  {
    title: "Resume a schedule",
    description: "Resume a paused schedule. No content on success.",
    inputSchema: { id: z.string().describe("Schedule id to resume.") },
  },
  async ({ id }) => run(() => client.post(`/schedules/${encodeURIComponent(id)}/resume`)),
);

server.registerTool(
  "delete_schedule",
  {
    title: "Delete a schedule",
    description: "Permanently delete a schedule by id. No content on success.",
    inputSchema: { id: z.string().describe("Schedule id to delete.") },
  },
  async ({ id }) => run(() => client.delete(`/schedules/${encodeURIComponent(id)}`)),
);

// ─── Buffers ──────────────────────────────────────────────────────────────────

server.registerTool(
  "create_buffer",
  {
    title: "Create a buffer",
    description:
      "Create a buffer — a rate-limited outbound queue. Items pushed to it drain to `url` " +
      "at most `rate_limit` per second, with retries. Use this to call rate-limited APIs " +
      "(Stripe, Shopify, LLMs) without hitting 429s. Returns the new buffer.",
    inputSchema: {
      name: z.string().describe("Human-readable buffer name."),
      url: z.string().url().describe("Target URL each item is delivered to."),
      rate_limit: z
        .number()
        .positive()
        .describe("Max deliveries per second (the drain rate)."),
      method: httpMethod.optional(),
      headers: headers.optional(),
      timeout_seconds: z.number().int().min(1).optional(),
      max_retries: z.number().int().min(0).optional(),
      backoff: backoff.optional(),
      webhook_url: z.string().url().optional(),
      webhook_headers: headers.optional(),
    },
  },
  async (input) => run(() => client.post("/buffers", input)),
);

server.registerTool(
  "list_buffers",
  {
    title: "List buffers",
    description: "List buffers. Cursor-paginated via `next_cursor`.",
    inputSchema: {
      cursor: z.string().optional().describe("Pagination cursor."),
      limit: z.number().int().min(1).max(100).optional().describe("Page size."),
    },
  },
  async (input) => run(() => client.get("/buffers", input)),
);

server.registerTool(
  "push_buffer_item",
  {
    title: "Push an item onto a buffer",
    description:
      "Enqueue one item onto a buffer. It is delivered to the buffer's URL respecting the " +
      "buffer's rate limit and retry policy. Returns the created item.",
    inputSchema: {
      buffer_id: z.string().describe("Buffer id to push onto."),
      body: z.string().optional().describe("Request body for this item (raw string)."),
      headers: headers.optional(),
    },
  },
  async ({ buffer_id, ...body }) =>
    run(() => client.post(`/buffers/${encodeURIComponent(buffer_id)}/items`, body)),
);

server.registerTool(
  "buffer_stats",
  {
    title: "Buffer stats",
    description:
      "Server-aggregated status breakdown for a buffer: pending/running/completed/failed/total " +
      "counts and success_rate (not page-limited).",
    inputSchema: { buffer_id: z.string().describe("Buffer id.") },
  },
  async ({ buffer_id }) => run(() => client.get(`/buffers/${encodeURIComponent(buffer_id)}/stats`)),
);

server.registerTool(
  "replay_buffer_item",
  {
    title: "Replay a failed buffer item",
    description:
      "Re-run a permanently-failed buffer item. Clones it onto the tail of the buffer so it " +
      "drains in order after the current queue. 409 if the item is not failed.",
    inputSchema: {
      buffer_id: z.string().describe("Buffer id."),
      item_id: z.string().describe("Failed item id to replay."),
    },
  },
  async ({ buffer_id, item_id }) =>
    run(() => client.post(`/buffers/${encodeURIComponent(buffer_id)}/items/${encodeURIComponent(item_id)}/replay`)),
);

// ─── Alert channels ───────────────────────────────────────────────────────────

server.registerTool(
  "list_alert_channels",
  {
    title: "List alert channels",
    description:
      "List alert channels. Channels are notified when a job or buffer item exhausts its " +
      "retries (a permanent failure).",
    inputSchema: {},
  },
  async () => run(() => client.get("/alerts")),
);

server.registerTool(
  "create_alert_channel",
  {
    title: "Create an alert channel",
    description:
      "Create an alert channel notified on permanent failures. `type` is 'webhook' or 'slack' " +
      "(email is not supported). `target` is the webhook/Slack URL.",
    inputSchema: {
      type: z.enum(["webhook", "slack"]).describe("Channel type."),
      target: z.string().url().describe("Destination URL (webhook endpoint or Slack webhook)."),
      name: z.string().optional().describe("Optional friendly name."),
    },
  },
  async (input) => run(() => client.post("/alerts", input)),
);

// ─── Analytics / billing ──────────────────────────────────────────────────────

server.registerTool(
  "job_stats",
  {
    title: "Job stats",
    description:
      "Aggregate job execution stats over the last `days` (default 30, clamped 1–365): " +
      "totals, success_rate, avg and p95 duration.",
    inputSchema: {
      days: z.number().int().min(1).max(365).optional().describe("Lookback window in days."),
    },
  },
  async ({ days }) => run(() => client.get("/stats/jobs", { days })),
);

server.registerTool(
  "usage_stats",
  {
    title: "Usage stats",
    description:
      "Daily usage buckets (job + buffer executions) over the last `days` (default 30), plus " +
      "current balance and plan.",
    inputSchema: {
      days: z.number().int().min(1).max(365).optional().describe("Lookback window in days."),
    },
  },
  async ({ days }) => run(() => client.get("/stats/usage", { days })),
);

server.registerTool(
  "get_balance",
  {
    title: "Get billing balance",
    description:
      "Current credit balance, plan (free/paid), daily limit and credits-per-dollar.",
    inputSchema: {},
  },
  async () => run(() => client.get("/billing/balance")),
);

// ─── Boot ─────────────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `fliq-mcp: connected over stdio (api=${FLIQ_API_URL})\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`fliq-mcp: fatal: ${(err as Error).message}\n`);
  process.exit(1);
});
