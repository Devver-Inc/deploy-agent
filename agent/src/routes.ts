import { Elysia, t } from "elysia";
import { COMMIT_PATTERN, Deployment, ID_PATTERN, REPO_PATTERN } from "./contract";
import { config } from "./config";
import * as deployments from "./deploy";
import { toApiError } from "./errors";
import { archive, createRepo, firstParentHistory, mergeCommits, nearestDeployed } from "./git";
import { metrics } from "./metrics";
import * as pm2 from "./pm2";
import { store } from "./store";

const idParams = t.Object({ id: t.String({ pattern: ID_PATTERN }) });
const repoParams = t.Object({ name: t.String({ pattern: REPO_PATTERN }) });
const commit = t.String({ pattern: COMMIT_PATTERN });
const encoder = new TextEncoder();
const sse = (event: string, data: unknown) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function phaseStream(label: string, work: (emit: deployments.Emit) => Promise<unknown>): Response {
  // The work goes on when the backend leaves: writing to a closed stream would make it fail.
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: Uint8Array) => {
        if (open) controller.enqueue(chunk);
      };
      const emit: deployments.Emit = (phase, durationMs) => send(sse("phase", { phase, durationMs }));
      // Installs and health checks can stay silent for a minute; idle connections get cut.
      const heartbeat = setInterval(() => send(encoder.encode(": ping\n\n")), 10_000);
      try {
        send(sse("done", await work(emit)));
      } catch (error) {
        console.error(`${label} failed: ${toApiError(error).message}`);
        send(sse("failed", toApiError(error)));
      } finally {
        clearInterval(heartbeat);
      }
      if (open) controller.close();
    },
    cancel() {
      open = false;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}

/** A service pod: builds and runs the deployments of one service. */
export const serviceRoutes = new Elysia()
  .put(
    "/deployments/:id",
    ({ params, body }) =>
      phaseStream(`deploy ${params.id}`, (emit) => deployments.deploy(params.id, body, emit)),
    { params: idParams, body: Deployment },
  )
  // Without the secret, for Prometheus; nginx does not serve it.
  .get("/metrics", () => new Response(metrics(), { headers: { "content-type": "text/plain; version=0.0.4" } }))
  .get("/deployments", () => deployments.list())
  .delete(
    "/deployments/:id",
    async ({ params, set }) => {
      await deployments.remove(params.id);
      set.status = 204;
    },
    { params: idParams },
  )
  .post(
    "/deployments/:id/:action",
    async ({ params, set }) => {
      await (params.action === "stop" ? deployments.stop(params.id) : deployments.restart(params.id));
      set.status = 204;
    },
    {
      params: t.Object({
        id: t.String({ pattern: ID_PATTERN }),
        action: t.Union([t.Literal("stop"), t.Literal("restart")]),
      }),
    },
  )
  .get(
    "/deployments/:id/logs",
    async ({ params, query }) =>
      new Response(await pm2.logs(deployments.find(params.id).release, query.tail ?? 200), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      }),
    { params: idParams, query: t.Object({ tail: t.Optional(t.Numeric({ minimum: 1, maximum: 5000 })) }) },
  )
  .get("/__devver/context", ({ request, set }) => {
    const host = (request.headers.get("host") ?? "").split(":")[0]!.toLowerCase();
    const release = store.byHost(host);
    if (!release) {
      set.status = 404;
      return { code: "DEPLOYMENT_NOT_FOUND", message: `No deployment serves ${host}.` };
    }
    return {
      deploymentId: release.id,
      repo: release.repo,
      ref: release.ref,
      projectId: config.projectId,
      organizationId: config.organizationId,
    };
  });

/** The project's git pod: receives the pushes and hands the code to the service pods. */
export const gitRoutes = new Elysia()
  .post(
    "/repos/:name",
    async ({ params, set }) => {
      await createRepo(params.name);
      set.status = 204;
    },
    { params: repoParams },
  )
  .get(
    "/repos/:name/archive/:commit",
    async ({ params }) =>
      new Response(await archive(params.name, params.commit), { headers: { "content-type": "application/x-tar" } }),
    { params: t.Object({ name: t.String({ pattern: REPO_PATTERN }), commit }) },
  )
  .post(
    "/repos/:name/parent",
    async ({ params, body }) => {
      const history = await firstParentHistory(params.name, body.commit);
      const deployed = new Map(body.candidates.map((c) => [c.commit, c.deploymentId]));
      return { parentDeploymentId: nearestDeployed(history, deployed) };
    },
    {
      params: repoParams,
      body: t.Object({
        commit,
        candidates: t.Array(
          t.Object({ deploymentId: t.String({ pattern: ID_PATTERN }), commit }),
          { maxItems: 10_000 },
        ),
      }),
    },
  )
  .post(
    "/repos/:name/merge",
    async ({ params, body }) => ({ commit: await mergeCommits(params.name, body.first, body.second) }),
    {
      params: repoParams,
      body: t.Object({ first: commit, second: commit }),
    },
  );
