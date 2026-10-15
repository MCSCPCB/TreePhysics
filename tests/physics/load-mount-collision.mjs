import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { build } from "esbuild";

const output = new URL("../../.tmp/physics-tests/", import.meta.url);
const outputPath = fileURLToPath(output);
await mkdir(output, { recursive: true });
await build({
  entryPoints: ["src/physics/obb/internal/MountCollision.ts"],
  outfile: resolve(outputPath, "MountCollision.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  packages: "external",
  logLevel: "silent",
  plugins: [{
    name: "tree-physics-test-aliases",
    setup(context) {
      context.onResolve({ filter: /^@src\// }, args => ({
        path: resolve("src", `${args.path.slice(5)}.ts`)
      }));
    }
  }]
});
export const mountCollision = await import(new URL("MountCollision.mjs", output));
