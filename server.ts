/**
 * Entry point for Table Analysis: serves the bundled web UI and JSON/SSE API on 127.0.0.1:${PORT}.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import page from "./public/index.html";
import { AnalysesService } from "./src/analyses.ts";
import { apiRoutes } from "./src/api.ts";
import { PythonEnv } from "./src/python.ts";
import { spaceClient } from "./src/space.ts";
import { Store } from "./src/store.ts";

const appDir = import.meta.dir;
const port = Number(process.env.PORT) || 8718;
const dataDir = process.env.SPACE_APP_DATA_DIR || join(appDir, "data");
mkdirSync(dataDir, { recursive: true });

const store = new Store(join(dataDir, "app.db"));

const apiUrl = process.env.SPACE_API_URL || "";
const appToken = process.env.SPACE_APP_TOKEN || "";
const appName = process.env.SPACE_APP || "table-analysis";
const space = apiUrl && appToken ? spaceClient(apiUrl, appToken, appName) : null;

let svcRef: AnalysesService | null = null;
const pyEnv = new PythonEnv(dataDir, join(appDir, "python", "requirements.txt"), (state) => {
  svcRef?.emit({ type: "env", env: state });
});
const svc = new AnalysesService(store, dataDir, appDir, pyEnv, space, "analyst");
svcRef = svc;

// Check if venv is already ready without triggering a heavy install at boot
void pyEnv.ready().then((ok) => {
  if (ok) {
    pyEnv.state = { state: "ready", stage: null };
    svc.emit({ type: "env", env: pyEnv.state });
  }
});

// Re-attach to any agent runs that were in flight before a restart
const resumed = svc.resume();
if (resumed > 0) console.log(`table-analysis: resumed ${resumed} in-flight agent run(s)`);

const iconPath = join(appDir, "icon.svg");

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  idleTimeout: 255,
  development: false,
  routes: {
    "/": page,
    "/healthz": new Response("ok"),
    "/icon.svg": () => new Response(Bun.file(iconPath), { headers: { "content-type": "image/svg+xml" } }),
    ...apiRoutes(svc),
  },
  fetch() {
    return new Response("Not Found", { status: 404 });
  },
});

console.log(`table-analysis listening on http://127.0.0.1:${server.port}`);

const shutdown = () => {
  server.stop();
  store.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
