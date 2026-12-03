import { fork } from "node:child_process";

const resolverEntry = new URL(import.meta.url);
const resolverArgument = "--resolve-node-imports";
const resolverFlags = [
  "--experimental-import-meta-resolve",
  "--no-addons",
  "--no-experimental-require-module",
];

/**
 * Run observations with a native ESM resolver that uses only the node and import
 * export conditions. The child receives no ambient loader options. It resolves
 * URLs against the supplied importer without loading the resolved modules.
 */
export async function withNodeImportResolution(observe) {
  let child;
  let exited;
  let scopeClosed = false;
  let failed;
  let requestId = 0;
  const pending = new Map();

  function fail(error) {
    failed = error;
    for (const { reject } of pending.values()) reject(error);
    pending.clear();
  }

  function start() {
    child = fork(resolverEntry, [resolverArgument], {
      env: {},
      execArgv: resolverFlags,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    exited = new Promise(resolve => {
      child.once("exit", resolve);
      child.once("error", () => {
        if (child.pid === undefined) resolve();
      });
    });
    child.on("error", fail);
    child.once("exit", (code, signal) => {
      if (pending.size || code !== 0) fail(new Error(`native import resolver exited (${signal ?? code})`));
    });
    child.on("message", ({ id, address, error }) => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (error) request.reject(Object.assign(new Error(error.message), { code: error.code }));
      else request.resolve(address);
    });
  }

  async function resolveImport(specifier, parentURL) {
    if (typeof specifier !== "string" || typeof parentURL !== "string") {
      throw new TypeError("native import resolution requires a specifier and parent URL");
    }
    if (scopeClosed) throw new Error("native import resolution scope is closed");
    if (failed) throw failed;
    if (!child) {
      try { start(); } catch (error) { fail(error); throw error; }
    }
    const id = requestId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.send({ id, specifier, parentURL }, error => {
        if (error) fail(error);
      });
    });
  }

  let result;
  try {
    result = await observe(resolveImport);
  } finally {
    scopeClosed = true;
    if (child?.connected) child.disconnect();
    if (exited) await exited;
  }
  if (failed) throw failed;
  return result;
}

// Reuse this module as the subprocess entry so a traced runtime retains it.
if (import.meta.main && process.send && process.argv[2] === resolverArgument) {
  process.on("message", ({ id, specifier, parentURL }) => {
    let response;
    try {
      response = { id, address: import.meta.resolve(specifier, parentURL) };
    } catch (error) {
      response = { id, error: { code: error.code, message: error.message } };
    }
    if (process.connected) process.send(response);
  });
}
