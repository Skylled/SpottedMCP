// Where SPOTTED_CLIENT_ID comes from. On the host it is a plain env var set by
// Ground Control's registry in the launchd job, with no .env anywhere; for a
// manual run it may come from a .env in the working directory. These tests
// run the real entry point both ways, the way package.json and the service
// cmd do: `node src/main.ts [auth]`, with main.ts loading any .env itself.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { envFileWarning } from "../src/config.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** The parent's environment minus anything SpottedMCP reads, plus `extra`. */
function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("SPOTTED_") && !k.startsWith("SPOTIFY_")) env[k] = v;
  }
  return { ...env, ...extra };
}

interface Run {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  /** Resolves with stdout once `pattern` appears in it; rejects if the process exits first. */
  waitFor(pattern: RegExp): Promise<string>;
  stop(): Promise<number | null>;
}

/** Starts `node src/main.ts ...args` in `cwd`, as npm and the service cmd do. */
function start(cwd: string, env: NodeJS.ProcessEnv, args: string[] = []): Run {
  const child = spawn(process.execPath, [MAIN, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    waitFor(pattern) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; stdout=${out} stderr=${err}`)), 10_000);
        const check = () => {
          if (pattern.test(out)) {
            clearTimeout(timer);
            child.stdout!.off("data", check);
            resolve(out);
          }
        };
        child.stdout!.on("data", check);
        check();
        void exited.then((code) => {
          clearTimeout(timer);
          if (!pattern.test(out)) reject(new Error(`exited ${code} before ${pattern}; stdout=${out} stderr=${err}`));
        });
      });
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      return exited;
    },
  };
}

describe(".env permission warning", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "spottedmcp-envmode-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("is silent when there is no .env", () => {
    assert.equal(envFileWarning(join(dir, ".env")), undefined);
  });
  it("is silent for a 600 file and warns, without the contents, for a group/world-readable one", async () => {
    const path = join(dir, ".env");
    await writeFile(path, "SPOTTED_CLIENT_ID=fake-id-from-file\n");
    await chmod(path, 0o600);
    assert.equal(envFileWarning(path), undefined);
    await chmod(path, 0o644);
    const w = envFileWarning(path);
    assert.match(w ?? "", /mode 644; it should be 600/);
    assert.ok(!w!.includes("fake-id-from-file"));
  });
});

describe("client ID from the environment only (the host: registry env, no .env)", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "spottedmcp-noenv-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("the server starts cleanly: no .env warning, no not-configured warning, health is up", async () => {
    const port = await freePort();
    const run = start(dir, cleanEnv({ SPOTTED_CLIENT_ID: "fake-env-client", SPOTTED_PORT: String(port), SPOTTED_TOKEN_DIR: join(dir, "tokens") }));
    try {
      await run.waitFor(/spottedmcp listening on/);
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(res.status, 200);
      assert.equal(run.stderr(), "", "nothing on stderr: no .env warning, no SPOTTED_CLIENT_ID warning");
    } finally {
      assert.equal(await run.stop(), 0);
    }
  });

  it("`auth` works with the ID prefixed on the command line, and puts it in the authorize URL", async () => {
    const port = await freePort();
    const run = start(
      dir,
      cleanEnv({ SPOTTED_CLIENT_ID: "fake-env-client", SPOTTED_REDIRECT_URI: `http://127.0.0.1:${port}/callback`, SPOTTED_TOKEN_DIR: join(dir, "tokens") }),
      ["auth"],
    );
    try {
      const out = await run.waitFor(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/);
      const url = new URL(out.match(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/)![0]);
      assert.equal(url.searchParams.get("client_id"), "fake-env-client");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      assert.equal(run.stderr(), "");
    } finally {
      await run.stop();
    }
  });

  it("without the ID anywhere, `auth` fails with not_configured and the server only warns", async () => {
    const authRun = start(dir, cleanEnv({ SPOTTED_TOKEN_DIR: join(dir, "tokens") }), ["auth"]);
    const code = await new Promise<number | null>((r) => authRun.child.on("exit", r));
    assert.equal(code, 1);
    assert.match(authRun.stderr(), /not_configured: Set SPOTTED_CLIENT_ID/);

    const port = await freePort();
    const run = start(dir, cleanEnv({ SPOTTED_PORT: String(port), SPOTTED_TOKEN_DIR: join(dir, "tokens") }));
    try {
      await run.waitFor(/spottedmcp listening on/);
      assert.match(run.stderr(), /SPOTTED_CLIENT_ID is not set/);
      assert.doesNotMatch(run.stderr(), /\.env is mode/);
    } finally {
      await run.stop();
    }
  });

  it("still refuses to start while a client secret is in the environment", async () => {
    const run = start(dir, cleanEnv({ SPOTTED_CLIENT_ID: "fake-env-client", SPOTTED_CLIENT_SECRET: "fake-secret-value" }));
    const code = await new Promise<number | null>((r) => run.child.on("exit", r));
    assert.notEqual(code, 0);
    assert.match(run.stderr(), /SPOTTED_CLIENT_SECRET is set/);
    assert.ok(!run.stderr().includes("fake-secret-value"));
  });
});

describe("client ID from a .env (manual runs)", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "spottedmcp-dotenv-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("a 600 .env in the working directory supplies the ID, with no warning", async () => {
    const port = await freePort();
    await writeFile(join(dir, ".env"), `SPOTTED_CLIENT_ID=fake-file-client\nSPOTTED_REDIRECT_URI=http://127.0.0.1:${port}/callback\n`, { mode: 0o600 });
    const run = start(dir, cleanEnv({ SPOTTED_TOKEN_DIR: join(dir, "tokens") }), ["auth"]);
    try {
      const out = await run.waitFor(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/);
      const url = new URL(out.match(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/)![0]);
      assert.equal(url.searchParams.get("client_id"), "fake-file-client");
      assert.equal(run.stderr(), "");
    } finally {
      await run.stop();
    }
  });

  it("the environment wins over .env when both set the ID", async () => {
    const port = await freePort();
    await writeFile(join(dir, ".env"), `SPOTTED_CLIENT_ID=fake-file-client\nSPOTTED_REDIRECT_URI=http://127.0.0.1:${port}/callback\n`, { mode: 0o600 });
    await chmod(join(dir, ".env"), 0o600);
    const run = start(dir, cleanEnv({ SPOTTED_CLIENT_ID: "fake-env-client", SPOTTED_TOKEN_DIR: join(dir, "tokens") }), ["auth"]);
    try {
      const out = await run.waitFor(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/);
      const url = new URL(out.match(/https:\/\/accounts\.spotify\.com\/authorize\?\S+/)![0]);
      assert.equal(url.searchParams.get("client_id"), "fake-env-client");
    } finally {
      await run.stop();
    }
  });

  it("a client secret in .env is refused like one in the environment", async () => {
    await writeFile(join(dir, ".env"), "SPOTTED_CLIENT_ID=fake-file-client\nSPOTIFY_CLIENT_SECRET=fake-secret-value\n", { mode: 0o600 });
    await chmod(join(dir, ".env"), 0o600);
    const run = start(dir, cleanEnv({ SPOTTED_TOKEN_DIR: join(dir, "tokens") }));
    const code = await new Promise<number | null>((r) => run.child.on("exit", r));
    assert.notEqual(code, 0);
    assert.match(run.stderr(), /SPOTIFY_CLIENT_SECRET is set/);
    assert.ok(!run.stderr().includes("fake-secret-value"));
  });

  it("a loose .env still works but warns", async () => {
    const port = await freePort();
    await writeFile(join(dir, ".env"), `SPOTTED_CLIENT_ID=fake-file-client\nSPOTTED_PORT=${port}\n`);
    await chmod(join(dir, ".env"), 0o644);
    const run = start(dir, cleanEnv({ SPOTTED_TOKEN_DIR: join(dir, "tokens") }));
    try {
      await run.waitFor(/spottedmcp listening on/);
      assert.match(run.stderr(), /\.env is mode 644; it should be 600/);
      assert.doesNotMatch(run.stderr(), /SPOTTED_CLIENT_ID is not set/);
    } finally {
      await run.stop();
    }
  });
});
