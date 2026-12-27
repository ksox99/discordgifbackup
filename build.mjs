import { build } from "esbuild";
import { cpSync, rmSync } from "node:fs";

rmSync("dist", { recursive: true, force: true });
const common = { bundle: true, sourcemap: false, logLevel: "warning", target: "es2023" };
await build({ ...common, entryPoints: ["src/main.ts", "src/preload.ts"], outdir: "dist", platform: "node", format: "cjs", external: ["electron"] });
await build({ ...common, entryPoints: ["src/renderer/app.ts"], outfile: "dist/renderer/app.js", platform: "browser", format: "iife" });
for (const f of ["index.html", "style.css"]) cpSync(`src/renderer/${f}`, `dist/renderer/${f}`);
