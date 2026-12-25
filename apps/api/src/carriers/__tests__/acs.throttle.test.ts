import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import type { EmailClientOptions } from "@azure/communication-email";
import { createAcsCarrier } from "../acs.js";
import type { OutboundMessage } from "../types.js";

// Transitive dependency of the ACS SDK: resolve it from there.
const requireHere = createRequire(import.meta.url);
const { createHttpHeaders } = createRequire(requireHere.resolve("@azure/communication-email"))("@azure/core-rest-pipeline");
type HttpClient = NonNullable<EmailClientOptions["httpClient"]>;

process.env.MAILROOM_ENCRYPTION_KEY ??= "0".repeat(64);

const msg: OutboundMessage = {
  id: "m1", from: "Shop <a@example.com>", to: ["b@example.org"], cc: [], bcc: [],
  subject: "s", html: "<p>x</p>", text: undefined, headers: {}, attachments: [],
};
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

function setup(post: Reply, get: Reply) {
  const calls: string[] = [];
  const httpClient: HttpClient = {
    async sendRequest(request) {
      calls.push(request.method);
      const r = request.method === "POST" ? post : get;
      return { request, status: r.status, headers: createHttpHeaders(r.headers ?? {}), bodyAsText: JSON.stringify(r.body ?? {}) };
    },
  };
  const carrier = createAcsCarrier(
    { type: "acs", connectionString: "endpoint=https://t.communication.azure.com/;accesskey=Zm9v", resourceId: "/x" },
    { httpClient },
    1,
  );
  return { carrier, calls };
}
const accepted: Reply = {
  status: 202,
  body: { id: "op-1", status: "Running" },
  headers: { "operation-location": "https://t.communication.azure.com/emails/operations/op-1?api-version=x", "content-type": "application/json" },
};
const json = { "content-type": "application/json" };

describe("acs send throttling", () => {
  it("surfaces a 429 on the send at once, marked as not sent", async () => {
    const { carrier, calls } = setup({ status: 429, headers: { "retry-after": "1800" } }, accepted);
    await expect(carrier.send(msg)).rejects.toMatchObject({ sendThrottled: true, retryAfterInMs: 1_800_000 });
    expect(calls).toEqual(["POST"]);
  }, 3000);

  it("treats a 429 on the status check as sent, without waiting or re-sending", async () => {
    const { carrier, calls } = setup(accepted, { status: 429, headers: { "retry-after": "1800" } });
    await expect(carrier.send(msg)).resolves.toEqual({ providerMessageId: "op-1" });
    expect(calls).toEqual(["POST", "GET"]);
  }, 3000);

  it("treats any other failed status check as sent", async () => {
    const { carrier, calls } = setup(accepted, { status: 401, body: { error: { message: "time difference" } }, headers: json });
    await expect(carrier.send(msg)).resolves.toEqual({ providerMessageId: "op-1" });
    expect(calls.filter((c) => c === "POST")).toHaveLength(1);
  }, 3000);

  it("stops after two status checks while ACS is still running", async () => {
    const { carrier, calls } = setup(accepted, { status: 200, body: { id: "op-1", status: "Running" }, headers: json });
    await expect(carrier.send(msg)).resolves.toEqual({ providerMessageId: "op-1" });
    expect(calls).toEqual(["POST", "GET", "GET"]);
  }, 3000);

  it("still reports an ACS rejection as a failure", async () => {
    const { carrier } = setup(accepted, { status: 200, body: { id: "op-1", status: "Failed", error: { message: "bad sender" } }, headers: json });
    await expect(carrier.send(msg)).rejects.toThrow(/ACS send failed/);
  }, 3000);

  it("still reports a refused send as a failure", async () => {
    const { carrier } = setup({ status: 400, body: { error: { message: "sender not linked" } }, headers: json }, accepted);
    await expect(carrier.send(msg)).rejects.toMatchObject({ statusCode: 400 });
  }, 3000);
});
