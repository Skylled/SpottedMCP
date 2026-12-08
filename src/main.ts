import { runAuthFlow, TokenManager, TokenStore } from "./auth.ts";
import { envFileWarning, loadConfig, loadDotEnv } from "./config.ts";
import { DjService } from "./dj.ts";
import { SpotError } from "./errors.ts";
import { buildHttpServer } from "./server.ts";
import { SpotifyClient } from "./spotify.ts";

// On the host there is no .env: SPOTTED_CLIENT_ID comes from the launchd job's
// environment (Ground Control's registry). A .env in the working directory is
// for manual runs. Both steps are silent when the file is missing.
loadDotEnv();
const envWarning = envFileWarning();
if (envWarning) console.warn(envWarning);
const cfg = loadConfig();

if (process.argv[2] === "auth") {
  try {
    const tok = await runAuthFlow(cfg);
    console.log(`Saved refresh token to ${new TokenStore(cfg.tokenDir).path} (0600). Granted scopes: ${tok.scope}`);
    process.exit(0);
  } catch (err) {
    console.error(`auth failed: ${err instanceof SpotError ? `${err.code}: ` : ""}${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
} else if (process.argv[2] !== undefined) {
  console.error(`unknown command ${JSON.stringify(process.argv[2])}; use no argument to serve, or \`auth\``);
  process.exit(2);
}

if (!cfg.clientId) console.warn("SPOTTED_CLIENT_ID is not set: every tool will fail with not_configured until it is");
const tokens = new TokenManager(cfg, new TokenStore(cfg.tokenDir));
const dj = new DjService(new SpotifyClient(cfg, tokens), cfg);
const http = buildHttpServer(cfg, dj);

http.listen(cfg.port, cfg.host, () => {
  console.log(
    `spottedmcp listening on http://${cfg.host}:${cfg.port}/mcp (health: /health); ` +
      `write prefix ${JSON.stringify(cfg.writePrefix)}, token dir ${cfg.tokenDir}`,
  );
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    console.log(`${sig}: shutting down`);
    http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3_000).unref();
  });
}
