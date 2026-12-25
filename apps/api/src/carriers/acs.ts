import { EmailClient, type EmailClientOptions } from "@azure/communication-email";
import { bareAddress } from "../address.js";
import { safeEqual } from "../crypto.js";
import { createAcsDomainProvisioner } from "./acs-domains.js";
import type {
  AcsConfig,
  Carrier,
  HookVerdict,
  NormalizedEvent,
  OutboundMessage,
  RawRequest,
} from "./types.js";
import type { EventType } from "@prisma/client";

/**
 * ACS carrier. Facts that are easy to get wrong (see CLAUDE.md):
 * - beginSend's poller operation id IS the messageId Event Grid later reports.
 * - Event Grid delivers an unsigned JSON array; authenticate via URL secret +
 *   topic assertion, and echo validationCode for SubscriptionValidationEvent.
 * - Payloads carry no subject/body — content exists only because we stored it.
 */

const STATUS_MAP: Record<string, EventType | undefined> = {
  Delivered: "DELIVERED",
  Bounced: "BOUNCED",
  Suppressed: "SUPPRESSED",
  Quarantined: "SPAM",
  FilteredSpam: "SPAM",
  Failed: "FAILED",
  // Expanded: log only — no normalized event.
};

const HARD_SUPPRESS: ReadonlySet<EventType> = new Set(["BOUNCED"] as EventType[]);

/** Pause before the last status check, long enough for ACS to reject a bad send. */
const STATUS_CHECK_DELAY_MS = 5_000;

/** Retry-After of a throttled response in ms, or undefined when absent/unusable. */
function retryAfterInMs(headers: { get(name: string): string | undefined }): number | undefined {
  const ms = headers.get("retry-after-ms") ?? headers.get("x-ms-retry-after-ms");
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const s = headers.get("retry-after");
  return s && Number.isFinite(Number(s)) ? Number(s) * 1000 : undefined;
}

/**
 * The SDK answers a 429 by sleeping out Retry-After (up to an hour) and then
 * retrying with the original, by then expired, signature. That pins a worker
 * slot and ends in a bogus "time difference" error. Fail at once instead.
 * The plain Error (not a RestError) keeps the SDK's retry policy out of it.
 */
const failFastOn429: NonNullable<EmailClientOptions["additionalPolicies"]>[number] = {
  position: "perRetry",
  policy: {
    name: "mailroomFailFastOn429",
    async sendRequest(request, next) {
      const response = await next(request);
      if (response.status !== 429) return response;
      throw Object.assign(new Error(`ACS throttled ${request.method} (429 Too Many Requests)`), {
        statusCode: 429,
        // Only a refused POST means "not sent": the worker may defer that one.
        sendThrottled: request.method === "POST",
        retryAfterInMs: retryAfterInMs(response.headers),
      });
    },
  },
};

export function createAcsCarrier(
  config: AcsConfig,
  clientOptions: EmailClientOptions = {},
  statusCheckDelayMs: number = STATUS_CHECK_DELAY_MS,
): Carrier {
  const client = new EmailClient(config.connectionString, {
    ...clientOptions,
    additionalPolicies: [...(clientOptions.additionalPolicies ?? []), failFastOn429],
  });

  return {
    type: "acs",

    // Provisioning needs ARM credentials the connection string does not carry.
    // Without them the carrier stays "manual": domains land VERIFIED at
    // creation, exactly as before this capability existed.
    domains: config.arm ? createAcsDomainProvisioner(config.arm) : undefined,

    async send(msg: OutboundMessage) {
      // ACS senderAddress must be a bare address; the display name comes from
      // the sender-username configuration on the ACS domain, not the payload.
      const sender = bareAddress(msg.from);
      if (!sender) throw new Error(`unparseable from address: ${msg.from}`);
      // Fed by the SDK for this send only: did ACS take the POST, under which
      // operation id (== Event Grid data.messageId), and what did it last say?
      const op = { accepted: false, id: undefined as string | undefined, status: "", error: "" };
      const onResponse = (raw: { status: number; request: { method: string }; parsedBody?: unknown; headers: { get(n: string): string | undefined } }) => {
        if (raw.status < 200 || raw.status >= 300) return;
        const body = (raw.parsedBody ?? {}) as { id?: string; status?: string; error?: { message?: string } };
        if (raw.request.method === "POST") {
          op.accepted = true;
          op.id = body.id ?? /\/operations\/([^/?#]+)/.exec(raw.headers.get("operation-location") ?? "")?.[1];
        }
        if (body.status) op.status = body.status.toLowerCase();
        if (body.error?.message) op.error = body.error.message;
      };
      const message = {
        senderAddress: sender,
        recipients: {
          to: msg.to.map((address) => ({ address })),
          cc: msg.cc.map((address) => ({ address })),
          bcc: msg.bcc.map((address) => ({ address })),
        },
        content: msg.html
          ? { subject: msg.subject, html: msg.html, plainText: msg.text }
          : { subject: msg.subject, plainText: msg.text ?? "" },
        replyTo: msg.replyTo ? [{ address: msg.replyTo }] : undefined,
        headers: Object.keys(msg.headers).length ? msg.headers : undefined,
        attachments: msg.attachments.length
          ? msg.attachments.map((a) => ({
              name: a.filename,
              contentType: a.contentType,
              contentInBase64: a.content,
            }))
          : undefined,
      };

      // At most two status checks per send (one inside beginSend, one here), not
      // pollUntilDone: ACS throttles status reads, and polling every ~2s ran
      // into that about 60 sends in. The checks only exist to catch an immediate
      // ACS rejection; the real outcome arrives through Event Grid.
      try {
        const poller = await client.beginSend(message, { onResponse });
        if (!poller.isDone()) {
          await new Promise((r) => setTimeout(r, statusCheckDelayMs));
          await poller.poll();
        }
      } catch (err) {
        // Once ACS has accepted the POST the mail is going out. A failed status
        // read must not surface as a failed send: a retry would be a duplicate.
        if (!op.accepted) throw err;
      }
      if (op.status === "failed" || op.status === "canceled") {
        throw new Error(`ACS send ${op.status}: ${op.error || "unknown error"}`);
      }
      if (!op.id) {
        if (!op.accepted) throw new Error("ACS send returned no operation id");
        return { providerMessageId: `acs-unknown-${msg.id}` };
      }
      return { providerMessageId: op.id };
    },

    async verifyHook(raw: RawRequest): Promise<HookVerdict> {
      const events = Array.isArray(raw.body) ? raw.body : [raw.body];
      const validation = events.find(
        (e: any) => e?.eventType === "Microsoft.EventGrid.SubscriptionValidationEvent",
      ) as any;
      if (validation) {
        return { ok: true, respondWith: { validationResponse: validation.data?.validationCode } };
      }
      for (const e of events as any[]) {
        const topic: string | undefined = e?.topic;
        if (!topic || !safeEqual(topic.toLowerCase(), config.resourceId.toLowerCase())) {
          return { ok: false, reason: "topic mismatch" };
        }
      }
      return { ok: true };
    },

    parseEvents(payload: unknown): NormalizedEvent[] {
      const events = Array.isArray(payload) ? payload : [payload];
      const out: NormalizedEvent[] = [];
      for (const e of events as any[]) {
        const eventType: string | undefined = e?.eventType;
        const data = e?.data ?? {};
        if (eventType === "Microsoft.Communication.EmailDeliveryReportReceived") {
          const type = STATUS_MAP[data.status as string];
          if (!type) continue; // Expanded and unknown statuses: log only
          out.push({
            providerMessageId: String(data.messageId ?? ""),
            type,
            recipient: data.recipient ? String(data.recipient) : undefined,
            occurredAt: new Date(
              data.deliveryAttemptTimeStamp ?? e.eventTime ?? Date.now(),
            ),
            providerRaw: e,
            suppress:
              type === "BOUNCED" && HARD_SUPPRESS.has(type)
                ? { reason: "HARD_BOUNCE" }
                : undefined,
            detail:
              data.deliveryStatusDetails?.statusMessage != null
                ? String(data.deliveryStatusDetails.statusMessage)
                : undefined,
          });
        } else if (eventType === "Microsoft.Communication.EmailEngagementTrackingReportReceived") {
          const engagement = String(data.engagementType ?? "").toLowerCase();
          const type: EventType | null =
            engagement === "view" ? "OPENED" : engagement === "click" ? "CLICKED" : null;
          if (!type) continue;
          out.push({
            providerMessageId: String(data.messageId ?? ""),
            type,
            recipient: data.recipient ? String(data.recipient) : undefined,
            occurredAt: new Date(data.userActionTimeStamp ?? e.eventTime ?? Date.now()),
            providerRaw: e,
            detail: data.engagementContext ? String(data.engagementContext) : undefined,
          });
        }
      }
      return out;
    },
  };
}
