// Builds the demo app and the portable intercom module into dist/.
//
//   dist/main.js                 demo app main process (bundles src/intercom/index.ts)
//   dist/index.html              demo app window (blank)
//   dist/intercom/preload.js     intercom engine preload
//   dist/intercom/engine.html    intercom engine page
//   dist/intercom/engine.js      intercom engine (SIP.js, runs in a hidden window)
//
// A host app that adopts the intercom module needs the three dist/intercom/*
// files shipped next to its own bundle; see README.md「移植到其他 Electron 專案」.
import { build } from "esbuild";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, "dist");
const src = (p) => resolve(root, "src", p);
const out = (p) => resolve(dist, p);

const common = { bundle: true, sourcemap: true, logLevel: "warning", legalComments: "none" };

await rm(dist, { recursive: true, force: true });
await mkdir(out("intercom"), { recursive: true });

await Promise.all([
  // Electron main process (Node)
  build({
    ...common,
    entryPoints: [src("app/main.ts")],
    outfile: out("main.js"),
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  }),
  // Sandboxed preload: may only require("electron"), so bundle everything else
  build({
    ...common,
    entryPoints: [src("intercom/preload.ts")],
    outfile: out("intercom/preload.js"),
    platform: "node",
    format: "cjs",
    target: "node22",
    external: ["electron"],
  }),
  // Engine renderer (Chromium)
  build({
    ...common,
    entryPoints: [src("intercom/engine/engine.ts")],
    outfile: out("intercom/engine.js"),
    platform: "browser",
    format: "iife",
    target: "chrome130",
  }),
  copyFile(src("intercom/engine/engine.html"), out("intercom/engine.html")),
  copyFile(src("app/index.html"), out("index.html")),
]);

console.log("built → dist/");
