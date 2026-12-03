import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { withNodeImportResolution } from "../src/node-import-resolution.mjs";

const owner = new URL("../src/node-import-resolution.mjs", import.meta.url).href;

async function createFixture(t) {
  const root = await mkdtemp(join(tmpdir(), "node-import-resolution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageDirectory = join(root, "node_modules", "provider");
  await mkdir(packageDirectory, { recursive: true });
  const files = {
    "package.json": { name: "entry", exports: "./main.mjs", imports: { "#bridge": "provider" } },
    "main.mjs": 'throw new Error("resolution executed the target")',
    "node_modules/provider/package.json": {
      exports: {
        ".": {
          ambient: "./wrong.mjs",
          "module-sync": "./wrong.mjs",
          "node-addons": "./wrong.mjs",
          import: "./import.mjs",
          require: "./wrong.mjs",
        },
        "./feature/*": "./features/*.mjs",
        "./hidden": null,
      },
    },
    "node_modules/provider/import.mjs": 'throw new Error("resolution executed the target")',
  };
  for (const [name, value] of Object.entries(files)) {
    await writeFile(join(root, name), typeof value === "string" ? value : JSON.stringify(value));
  }
  await symlink("main.mjs", join(root, "link.mjs"), "file");
  return {
    parentURL: pathToFileURL(join(root, "unwritten-importer.mjs")).href,
    address: name => pathToFileURL(join(root, name)).href,
  };
}

test("resolves against an authored parent URL without executing carriers", async t => {
  const { parentURL, address } = await createFixture(t);
  const cases = {
    provider: address("node_modules/provider/import.mjs"),
    "#bridge": address("node_modules/provider/import.mjs"),
    entry: address("main.mjs"),
    "./link.mjs?tag=1#preserved": address("main.mjs") + "?tag=1#preserved",
    "./missing.mjs": address("missing.mjs"),
    "./node_modules": address("node_modules"),
    "provider/feature/not-yet-authored": address("node_modules/provider/features/not-yet-authored.mjs"),
    "node:fs": "node:fs",
  };
  await withNodeImportResolution(async resolve => {
    await Promise.all(Object.entries(cases).map(async ([specifier, expected]) => {
      assert.equal(await resolve(specifier, parentURL), expected, specifier);
    }));
    await assert.rejects(() => resolve("provider/hidden", parentURL), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
    await assert.rejects(() => resolve("#absent", parentURL), { code: "ERR_PACKAGE_IMPORT_NOT_DEFINED" });
    await assert.rejects(() => resolve("uninstalled", parentURL), { code: "ERR_MODULE_NOT_FOUND" });
    await assert.rejects(() => resolve("./%2f", parentURL), { code: "ERR_INVALID_MODULE_SPECIFIER" });
  });
});

test("excludes ambient conditions and symlink flags from the resolution process", async t => {
  const { parentURL, address } = await createFixture(t);
  const program = `
    import { withNodeImportResolution } from ${JSON.stringify(owner)};
    const parentURL = process.argv[1];
    const urls = await withNodeImportResolution(resolve =>
      Promise.all([resolve("provider", parentURL), resolve("./link.mjs", parentURL)]));
    process.stdout.write(JSON.stringify(urls));
  `;
  const actual = execFileSync(process.execPath, ["--input-type=module", "--eval", program, parentURL], {
    env: { ...process.env, NODE_OPTIONS: "--conditions=ambient --preserve-symlinks" },
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(actual), [address("node_modules/provider/import.mjs"), address("main.mjs")]);
});

test("closes the resolver scope after completing the observation", async () => {
  const resolve = await withNodeImportResolution(async resolve => {
    assert.equal(await resolve("fs", "file:///unused.mjs"), "node:fs");
    return resolve;
  });
  await assert.rejects(() => resolve("fs", "file:///unused.mjs"), /scope is closed/);
});
