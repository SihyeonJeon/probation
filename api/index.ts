import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

const instance = randomUUID();
let first = true;
let service: ReturnType<typeof import("../src/service.ts")["createService"]> | undefined;

export default async function requestHandler(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", "http://localhost");
  const route = url.searchParams.get("__trial_route");
  if (route !== null && url.pathname === "/api/index") {
    url.searchParams.delete("__trial_route");
    request.url = (route === "home" ? "/" : "/" + route.replace(/^\/+/, "")) + url.search;
  }
  response.setHeader("X-Probation-Instance", instance);
  response.setHeader("X-Probation-First-Request", first ? "1" : "0");
  first = false;
  try {
    service ??= import("../src/service.ts").then(module => module.createService(process.env, true));
    await (await service).serve(request, response);
  } catch (error) {
    service = undefined;
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? "INITIALIZATION_FAILED";
    if (/^[A-Z0-9_]+$/.test(code)) {
      console.error("Probation startup error", code);
      if (!response.headersSent) response.setHeader("X-Probation-Start-Error", code);
    }
    if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("The trial service is unavailable.");
  }
}
