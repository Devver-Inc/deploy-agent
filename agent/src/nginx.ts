import { writeFileSync } from "fs";
import { config } from "./config";
import { store } from "./store";
import { AsyncMutex } from "./utils/async-mutex";
import { pollUntil } from "./utils/poll-until";
import { runOrThrow } from "./utils/exec";

const mutex = new AsyncMutex();

export function widgetConf(url: string): string {
  if (!url) return "";
  // Encoded so nothing can close the quotes or become an nginx $variable.
  const src = url.replace(/["'<>$\\\s;{}]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
  return `sub_filter '</body>' '<script src="${src}" defer></script></body>';\n`;
}

export function routesMap(routes: { host: string; port: number }[]): string {
  return routes.map(({ host, port }) => `${host} 127.0.0.1:${port};\n`).join("");
}

/** Each deployment's host and aliases, on its port; nginx refuses a host listed twice, so the last one wins. */
export function routeList(releases: { host: string; aliases?: string[]; port: number }[]): { host: string; port: number }[] {
  const routes = new Map<string, number>();
  for (const r of releases) {
    if (r.port) for (const host of [r.host, ...(r.aliases ?? [])]) routes.set(host, r.port);
  }
  return [...routes].map(([host, port]) => ({ host, port }));
}

export function syncRoutes(expect?: { host: string; port: number }): Promise<void> {
  return mutex.run(async () => {
    writeFileSync(config.paths.routes, routesMap(routeList(store.all())));
    await runOrThrow(["nginx", "-s", "reload"]);
    if (!expect) return;
    // `nginx -s reload` returns before the new workers serve the new map.
    await pollUntil(
      async () => {
        const response = await fetch("http://127.0.0.1/", {
          headers: { host: expect.host },
          redirect: "manual",
          signal: AbortSignal.timeout(2000),
        }).catch(() => undefined);
        return response?.headers.get("x-devver-upstream") === `127.0.0.1:${expect.port}`;
      },
      10_000,
      `nginx did not route ${expect.host} to port ${expect.port} within 10s`,
      50,
    );
  });
}

export function writeWidgetConf(): void {
  writeFileSync(config.paths.widget, widgetConf(config.widgetUrl));
}
