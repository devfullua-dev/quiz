// Bundle operational scripts (setup, migrate, seed, simulator) into self-contained ESM files for the Docker image.
import { build } from "esbuild";

await build({
  entryPoints: { setup: "scripts/setup.ts", migrate: "scripts/migrate.ts", seed: "scripts/seed.ts", simulator: "scripts/simulator.ts" },
  outdir: "dist-scripts",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  external: ["pg-native"],
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  logLevel: "info",
});
