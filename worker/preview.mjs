import { preview } from "vite";
import { startWorker } from "./local.mjs";
import { SLOT } from "../shared/periods.ts";

const { mf, worker } = await startWorker();

async function tick() {
  const res = await worker.scheduled({ scheduledTime: Date.now(), cron: "*/5 * * * *" });
  if (res.outcome !== "ok") throw new Error("Scheduled handler: " + res.outcome);
}

try {
  await tick();
  const api = await mf.ready;
  const server = await preview({
    root: "../custom-site",
    preview: {
      host: "127.0.0.1", port: 4179, strictPort: true,
      proxy: { "/api/": { target: api.origin, changeOrigin: true } },
    },
  });
  server.printUrls();
  const timer = setInterval(() => tick().catch(console.error), SLOT);
  server.httpServer.on("close", () => {
    clearInterval(timer);
    void mf.dispose();
  });
} catch (error) {
  await mf.dispose();
  throw error;
}
