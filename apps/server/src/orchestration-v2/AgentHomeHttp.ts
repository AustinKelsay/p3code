import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { BotRequest, type makeMessaging } from "./AgentHome.ts";

const path = "/api/agent-home/setup";
const headers = {
  "cache-control": "no-store",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
};

// Grok can inject a new routine's secret into a password input before it can use it from a shell.
const form = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>P3 Code · Automatic replies</title>
<style>body{font:16px system-ui;color-scheme:light dark;background:Canvas;color:CanvasText;margin:10vh auto;max-width:26rem;padding:1rem}
h1{font-size:1.4rem}label,input,button{display:block}label{margin-top:1rem}input,button{box-sizing:border-box;width:100%;font:inherit;padding:.65rem;margin-top:.4rem;border:1px solid #8888;border-radius:.5rem}button{background:#2353db;color:white;margin-top:1.5rem}</style>
<main><h1>Connect your bot to P3 Code</h1>
<p>Enter the one-time code and private routine details from your setup message.</p>
<form method="post" autocomplete="off">
<label>Setup code<input required name="code"></label>
<label>Webhook URL<input required name="url" type="url"></label>
<label>Webhook key (required for Grok Bot)<input name="key" type="password" autocomplete="off"></label>
<button>Connect routine</button></form></main></html>`;

export const setupRoute = ({
  register,
  respond,
}: Effect.Success<ReturnType<typeof makeMessaging>>) =>
  Layer.mergeAll(
    HttpRouter.add(
      "POST",
      "/api/agent-home/chat",
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const reject = HttpServerResponse.empty({ status: 403, headers });
        const ticket = /^Bearer +([^ ]+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (
          !ticket ||
          req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
        )
          return reject;
        return yield* req.json.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1048576)),
          Effect.flatMap(Schema.decodeUnknownEffect(BotRequest)),
          Effect.flatMap((body) => respond(ticket, body)),
          Effect.map((result) => HttpServerResponse.jsonUnsafe(result, { headers })),
          Effect.orElseSucceed(() => reject),
        );
      }).pipe(Effect.withTracerEnabled(false)),
    ),
    HttpRouter.add(
      "GET",
      path,
      Effect.succeed(HttpServerResponse.text(form, { headers, contentType: "text/html" })),
    ),
    HttpRouter.add(
      "POST",
      path,
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const reject = HttpServerResponse.text(
          "Setup failed. Copy a fresh setup message from P3.",
          { status: 400, headers },
        );
        if (
          req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
          "application/x-www-form-urlencoded"
        )
          return reject;
        const body = yield* req.text.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16384)),
          Effect.orElseSucceed(() => ""),
        );
        const fields = new URLSearchParams(body);
        const result = yield* register(
          fields.get("code")?.trim() ?? "",
          fields.get("url")?.trim() ?? "",
          fields.get("key") ?? "",
        ).pipe(Effect.option);
        return result._tag === "Some"
          ? HttpServerResponse.text(
              result.value.routine === "workspace"
                ? result.value.sent
                  ? "Test sent. Check the connection in P3."
                  : "Test delivery unconfirmed. Check P3 before retrying."
                : result.value.routine
                  ? result.value.sent
                    ? "Test sent. Approve the chat in P3 once your bot answers."
                    : "Routine saved. Check its settings and retry the test in P3."
                  : "Automatic replies enabled.",
              { headers },
            )
          : reject;
      }).pipe(Effect.withTracerEnabled(false)),
    ),
  );
