# Deploy Agent

One image, two kinds of pod in a project's namespace:

- **git pod** (`deploy-agent`, one per project): receives the pushes, stores the bare repos, answers
  the history questions (parent, merge) and hands the code of a commit to the service pods.
- **service pod** (`agent-<service>`, one per code service, when `DEVVER_SERVICE_NAME` is set): fetches
  a commit from the git pod, builds it, runs it as a PM2 process and serves each deployment on its own
  preview host through nginx.

The agent is an executor: the backend says "run this commit with these commands on this host"
and the agent makes it exist. Ids, hosts and the user env come from the backend.

## Stack

- **Runtime:** [Bun](https://bun.sh) + [Elysia](https://elysiajs.com)
- **Processes:** PM2 (`pm2-runtime` is PID 1 and supervises the agent, plus sshd (git pod) or nginx (service pod))
- **Proxy:** nginx, one static server with a `map $host → port`
- **Git:** sshd + git-shell, reached only through the git-gateway
- **Container:** Alpine Linux

## Ports

| Port | Pod | Who reaches it | Serves |
| ---- | --- | -------------- | ------ |
| 80   | service | Internet (Traefik, `*--<service>--<projectId>` hosts) | Previews only; unknown hosts get 404 |
| 8080 | both | backend; service pods on the git pod | Agent API, `x-devver-secret` header |
| 22   | git | git-gateway only | `git push` |

## Environment Variables

| Variable | Required | Description |
| -------- | -------- | ----------- |
| `DEVVER_SECRET` | **Yes** | Per-project API token (from Vault through ESO) |
| `DEVVER_PROJECT_ID` | **Yes** | Project id; suffix of every preview host |
| `DEVVER_SERVICE_NAME` | No | The service this pod runs. Unset: git pod |
| `DEVVER_GIT_URL` | No | API of the git pod, `http://deploy-agent:8080` by default |
| `DEVVER_PREVIEW_DOMAIN` | Service pod | e.g. `preview.devver.app` |
| `DEVVER_ORGANIZATION_ID` | No | Returned by `/__devver/context` |
| `DEVVER_BACKEND_URL` | No | Internal backend URL; enables the boot reconcile |
| `DEVVER_WIDGET_URL` | No | Overlay script injected before `</body>` |
| `DEVVER_GIT_GATEWAY_PUBLIC_KEY` | No | Git pod: the only key sshd accepts. Unset: no SSH access |

User code never sees these: install, build and start get only `PATH`, `HOME`, `LANG`, `TZ`,
the runtime's cache variables, `PORT`/`HOST` and the deployment's own env.

## API

Types: [agent/src/contract.ts](agent/src/contract.ts). Every error is `{ code, message, logs? }`.

Service pod:

| Method | Path | Result |
| ------ | ---- | ------ |
| `PUT` | `/deployments/:id` | `text/event-stream`: `phase`… then `done` (status) or `failed` (error) |
| `GET` | `/deployments` | `DeploymentStatus[]` |
| `DELETE` | `/deployments/:id` | 204 |
| `POST` | `/deployments/:id/{restart,stop}` | 204; to start again, `PUT` the same deployment |
| `GET` | `/deployments/:id/logs?tail=200` | `text/plain` |

Git pod:

| Method | Path | Result |
| ------ | ---- | ------ |
| `POST` | `/repos/:name` | 204 (idempotent) |
| `POST` | `/repos/:name/parent` | `{ parentDeploymentId }`: nearest deployed first-parent ancestor |
| `POST` | `/repos/:name/merge` | `{ commit }`, or 409 `MERGE_CONFLICT` / `UNRELATED_HISTORIES` |
| `GET` | `/repos/:name/archive/:commit` | `application/x-tar`, the commit's files |

`GET /health` answers on both, without auth. So does `GET /metrics` on a service pod, for Prometheus:
memory, CPU and state of each deployment, the agent's own share, the disk used, and which branch URLs are up.

```ts
PUT body = { repo, ref /* full commit */, host, aliases?, service: { root?, install?, build?, start?, worker? }, env? }
DeploymentStatus = { id, repo, ref, commit, host, status: "running" | "stopped" | "failed", startedAt }
```

The same `id` with the same commit, host, service and env is a no-op, so the backend can resend
everything safely. If its process is gone, the build on the volume is started again. Push URL: `ssh://<projectId>@<git host>/app/repos/<repo>.git`.

## How a deploy runs

1. **checkout:** the commit's archive, from the git pod, is unpacked into a new `deployments/<id>/<release>`.
   There is no `.git` in it.
2. **install:** skipped when the lockfiles hash equals the running release's: `node_modules` is
   hardlinked (`cp -al`) from it. Otherwise the runtime's install runs (caches on the same volume).
3. **build:** `.next/cache` and `node_modules/.vite` are hardlinked from the previous release first.
4. **start:** PM2 starts the app on a new free port; any HTTP answer on `$PORT` within 60 s will do.
   A `worker` has no route: it must run for 5 s without a restart.
5. **route:** `routes.map` is rewritten, nginx reloads, the old process and directory are deleted.

A failure before the swap deletes only the new release; the old one keeps serving. Releases are
never moved. A Node app sent without `build`/`start` runs its `dev` script.

A push only stores the code: deploys happen when the CLI asks the backend. On boot a service pod waits for
the git pod and asks the backend for its desired deployments
(`GET /internal/projects/:projectId/services/:service/deployments`), then applies them, the latest first. Stopped ones stay stopped.
It waits as long as they are unreachable, and tries a deployment that failed again after 1 minute, then up to every 30.
An app that crashes is restarted for as long as it does, at most every 15 s; a deploy gives up after 5 crashes.

Install and build stop after 20 minutes each, or when the pod is about to run out of memory. When a running
app fills the memory, only that app is restarted. Logs are trimmed at 20 MB, package caches at 1.5 GB.

## Container layout

```
/app                               # git pod
├── repos/<repo>.git               # bare repos (git user), never pruned
└── data/ssh/                      # sshd host key

/app                               # service pod
├── deployments/<id>/<release>/    # immutable releases (deploy user)
├── caches/                        # npm/bun/pip/gem/go, same volume as deployments (hardlinks)
├── data/deployments.json          # id → running release, port, host, commit
└── nginx/routes.map, widget.conf  # generated
```

## Development

```bash
cd agent
bun install
bun run typecheck && bun test
```
