import { t, type Static } from "elysia";

export const ID_PATTERN = "^[a-z0-9][a-z0-9-]{0,62}$";
// Repos are named after a root commit: 40 (SHA-1) or 64 (SHA-256) hex characters.
export const REPO_PATTERN = "^[a-z0-9][a-z0-9-]{0,63}$";
export const HOST_PATTERN =
  "^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$";
export const COMMIT_PATTERN = "^([0-9a-f]{40}|[0-9a-f]{64})$";

export const ServiceSpec = t.Object({
  root: t.Optional(t.String()),
  install: t.Optional(t.String()),
  build: t.Optional(t.String()),
  start: t.Optional(t.String()),
  // No HTTP server: no URL, and no answer expected at start.
  worker: t.Optional(t.Boolean()),
});

export const Deployment = t.Object({
  repo: t.String({ pattern: REPO_PATTERN }),
  ref: t.String({ pattern: COMMIT_PATTERN }),
  host: t.String({ pattern: HOST_PATTERN }),
  // Branch URLs: taken from any other deployment once this one serves.
  aliases: t.Optional(t.Array(t.String({ pattern: HOST_PATTERN }), { maxItems: 10 })),
  service: ServiceSpec,
  env: t.Optional(t.Record(t.String(), t.String())),
});

export type ServiceSpec = Static<typeof ServiceSpec>;
export type Deployment = Static<typeof Deployment>;

export type Phase = "checkout" | "install" | "build" | "start" | "route";

export interface DeploymentStatus {
  id: string;
  repo: string;
  ref: string;
  commit: string;
  host: string;
  status: "running" | "stopped" | "failed";
  startedAt: string;
}

export interface ApiError {
  code: string;
  message: string;
  logs?: string;
}
