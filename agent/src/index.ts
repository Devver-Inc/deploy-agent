import { Elysia } from "elysia";
import { timingSafeEqual } from "crypto";
import { config } from "./config";
import { forgetDeadPorts, guardMemory, reconcile } from "./deploy";
import { trimLogs } from "./pm2";
import { AgentError, toApiError } from "./errors";
import { measureDisk } from "./metrics";
import { syncRoutes, writeWidgetConf } from "./nginx";
import { gitRoutes, serviceRoutes } from "./routes";

const { secret, previewDomain, projectId, service } = config;
if (!secret || !projectId || (service && !previewDomain)) {
  throw new Error("DEVVER_SECRET and DEVVER_PROJECT_ID are required, and DEVVER_PREVIEW_DOMAIN for a service");
}
const expected = Buffer.from(secret);
const PUBLIC_PATHS = new Set(["/health", "/__devver/context", "/metrics"]);

function matchesSecret(candidate: string | null): boolean {
  const received = Buffer.from(candidate ?? "");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

new Elysia()
  .onError(({ code, error, set }) => {
    if (code === "VALIDATION") {
      set.status = 422;
      return { code: "VALIDATION_ERROR", message: error.message };
    }
    if (code === "NOT_FOUND") {
      set.status = 404;
      return { code: "NOT_FOUND", message: "Not found." };
    }
    set.status = error instanceof AgentError ? error.status : 500;
    return toApiError(error);
  })
  .onBeforeHandle(({ request, path, set }) => {
    if (PUBLIC_PATHS.has(path) || matchesSecret(request.headers.get("x-devver-secret"))) return;
    set.status = 401;
    return { code: "UNAUTHORIZED", message: "Unauthorized." };
  })
  .get("/health", () => ({ status: "ok" }))
  .use(service ? serviceRoutes : gitRoutes)
  .listen(config.port);

console.log(`Deploy Agent running on port ${config.port}, ${service ? `service ${service}` : "git"}`);
setInterval(trimLogs, 10_000);
if (service) {
  writeWidgetConf();
  await forgetDeadPorts();
  setInterval(guardMemory, 100);
  setInterval(() => void measureDisk(), 30 * 60_000);
  void measureDisk();
  // nginx may still be starting; the file is written either way and read at its start.
  await syncRoutes().catch((error) => console.error("initial nginx reload:", String(error)));
  void reconcile();
}
