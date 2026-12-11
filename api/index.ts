import type { IncomingMessage, ServerResponse } from "node:http";
import { createService } from "../src/service.ts";

let service: ReturnType<typeof createService> | undefined;

export default async function requestHandler(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", "http://localhost");
  const route = url.searchParams.get("__trial_route");
  if (route !== null && url.pathname === "/api/index") {
    url.searchParams.delete("__trial_route");
    request.url = "/" + route.replace(/^\/+/, "") + url.search;
  }
  service ??= createService(process.env, true);
  try {
    await (await service).serve(request, response);
  } catch {
    service = undefined;
    if (!response.headersSent) response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("The trial service is unavailable.");
  }
}
