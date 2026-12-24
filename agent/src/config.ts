const env = process.env;

export const config = {
  port: Number(env.PORT ?? 8080),
  secret: env.DEVVER_SECRET,
  projectId: env.DEVVER_PROJECT_ID,
  // Set: this pod builds and runs that one service. Unset: it is the project's git pod.
  service: env.DEVVER_SERVICE_NAME,
  gitUrl: (env.DEVVER_GIT_URL ?? "http://deploy-agent:8080").replace(/\/+$/, ""),
  organizationId: env.DEVVER_ORGANIZATION_ID,
  previewDomain: env.DEVVER_PREVIEW_DOMAIN?.toLowerCase(),
  widgetUrl: env.DEVVER_WIDGET_URL ?? "",
  backendUrl: env.DEVVER_BACKEND_URL?.replace(/\/+$/, ""),
  paths: {
    repos: "/app/repos",
    deployments: "/app/deployments",
    caches: "/app/caches",
    store: "/app/data/deployments.json",
    routes: "/app/nginx/routes.map",
    widget: "/app/nginx/widget.conf",
  },
};
