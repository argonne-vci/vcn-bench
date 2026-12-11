// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile, copyFile } from "fs/promises";
import { spawnSync } from "child_process";

// Phase 41 build-time marker: the short git SHA baked into the bundle so
// server/appVersion.ts can resolve APP_VERSION without spawning git at
// runtime — the tier a git-less production container relies on. Wrapped in
// the same try/catch discipline as the rest of this script's git usage;
// falls back to the empty string (never an omitted key — an omitted key
// leaves the process.env lookup live in the bundle, reading a runtime
// environment variable nobody sets).
function getShortSha(): string {
  try {
    const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" });
    if (result.error || result.status !== 0) return "";
    return result.stdout.trim();
  } catch {
    return "";
  }
}

// Server deps to bundle, to reduce openat(2) syscalls and help cold start times.
// F066: this list had drifted badly — 10 of its 30 entries named packages that are not
// in package.json at all (@google/generative-ai, axios, cors, jsonwebtoken, nodemailer,
// openai, stripe, uuid, xlsx, zod-validation-error), while six real server dependencies
// were absent. Nothing caught it because `npm run build` is not run by either CI
// pipeline. Keep it in step with the `dependencies` block in package.json.
const allowlist = [
  "connect-pg-simple",
  "date-fns",
  "drizzle-orm",
  "drizzle-zod",
  "express",
  "express-rate-limit",
  "express-session",
  "memorystore",
  "multer",
  "nanoid",
  "passport",
  "passport-local",
  "pg",
  "ws",
  "zod",
  // F066: these ARE real server dependencies and were missing from the allowlist,
  // so they were being resolved at runtime instead of bundled.
  "archiver",
  "bcryptjs",
  "helmet",
  "jose",
  "socket.io",
  "yaml",
];

async function buildAll() {
  await rm("dist", { recursive: true, force: true });

  console.log("building client...");
  await viteBuild();

  console.log("building server...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];
  const externals = allDeps.filter((dep) => !allowlist.includes(dep));

  // F144: format MUST be "esm". Under "cjs", esbuild cannot provide `import.meta`, so every
  // `dirname(fileURLToPath(import.meta.url))` in the bundle evaluated to an empty value —
  // including `server/static.ts:6`, whose `path.resolve(__dirname, "public")` then missed
  // `dist/public` and made `npm start` throw "Could not find the build directory". The package
  // is `"type": "module"`, so a `.js` output is loaded as ESM without further ceremony.
  const common = {
    platform: "node" as const,
    bundle: true,
    format: "esm" as const,
    // F144: bundling CJS dependencies into an ESM output leaves esbuild's `require` shim
    // with nothing to call — the bundle dies at load with `Dynamic require of "path" is not
    // supported`. This banner gives the module scope the three CJS globals those deps expect.
    // Verified by actually starting `dist/index.js` and probing it over HTTP.
    banner: {
      js: [
        "import { createRequire as __cr } from 'module';",
        "import { fileURLToPath as __ftp } from 'url';",
        "import { dirname as __dn } from 'path';",
        "const require = __cr(import.meta.url);",
        "const __filename = __ftp(import.meta.url);",
        "const __dirname = __dn(__filename);",
      ].join("\n"),
    },
    define: {
      "process.env.NODE_ENV": '"production"',
      // F145: the build-time marker read by shared/bundled.ts. esbuild substitutes this
      // textually, so the output contains a literal comparison and reads no env var at
      // runtime. It is what makes the server resolve dist/ worker paths instead of the
      // .ts sources and the tsx binary, neither of which ship.
      "process.env.VCN_BENCH_BUNDLED": '"1"',
      // Phase 41 build-time marker: the short SHA server/appVersion.ts reads as tier 2 of
      // its fallback chain. Always defined, even when git is unavailable at build time —
      // JSON.stringify("") rather than an omitted key, per the same reasoning as above.
      "process.env.VCN_BENCH_BUILD_SHA": JSON.stringify(getShortSha()),
    },
    minify: true,
    external: externals,
    logLevel: "info" as const,
  };

  await esbuild({ ...common, entryPoints: ["server/index.ts"], outfile: "dist/index.js" });

  // F145: the two worker entry points, each bundled standalone so it can be loaded by a
  // plain `node` with no tsx hook and no TypeScript on disk. They are separate outputs
  // rather than extra entries in one call because each is spawned as its own thread or
  // process, and the code they share with the server is small next to the cost of getting
  // chunk splitting right for three unrelated entry points.
  console.log("building workers...");
  await esbuild({
    ...common,
    entryPoints: ["server/aiAnalysisWorker.ts"],
    outfile: "dist/aiAnalysisWorker.js",
  });
  await esbuild({
    ...common,
    entryPoints: ["metrics/score.worker.ts"],
    outfile: "dist/score.worker.js",
  });

  // F144: data files read at runtime relative to the bundle's own directory. esbuild does not
  // know about them — `vcn_runtime/ev_models.js:19` does a plain readFileSync — so the built
  // server died with ENOENT on dist/ev_models_data.json until this copy existed.
  console.log("copying runtime data files...");
  await copyFile("vcn_runtime/ev_models_data.json", "dist/ev_models_data.json");
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
