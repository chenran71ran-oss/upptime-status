import { bindings, defineConfig, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "status-monitor",
    entrypoint,
    compatibilityDate: "2026-12-17",
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true },
      redactQueryString: true,
    },
    env: { DB: bindings.d1({ name: "status-db", id: "7d0d4529-6469-4dac-9db7-dadc2d008c3d" }) },
    triggers: [
      triggers.scheduled({ schedule: "*/5 * * * *" }),
      triggers.fetch({ pattern: "status.chenran71ran.cc/api/*", zone: "chenran71ran.cc" }),
    ],
  },
});
