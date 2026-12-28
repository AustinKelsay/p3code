import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import type { makeMessaging } from "./AgentHome.ts";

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
<main><h1>Connect Grok Bot to P3 Code</h1>
<p>Use the one-time code from P3 to turn on automatic replies for this chat.</p>
<form method="post" autocomplete="off">
<label>Setup code<input required name="code"></label>
<label>Webhook URL<input required name="url" type="url"></label>
<label>Webhook key<input required name="key" type="password" autocomplete="off"></label>
<button>Enable automatic replies</button></form></main></html>`;

export const setupRoute = (
  register: Effect.Success<ReturnType<typeof makeMessaging>>["register"],
) =>
  Layer.merge(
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
        if (req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded")
          return reject;
        const body = yield* req.text.pipe(
          Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(16384)),
          Effect.orElseSucceed(() => ""),
        );
        const fields = new URLSearchParams(body);
        const ok = yield* register(
          fields.get("code")?.trim() ?? "",
          fields.get("url")?.trim() ?? "",
          fields.get("key") ?? "",
        ).pipe(Effect.isSuccess);
        return ok ? HttpServerResponse.text("Automatic replies enabled.", { headers }) : reject;
      }).pipe(Effect.withTracerEnabled(false)),
    ),
  );
