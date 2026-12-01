import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const clientPath =
  process.env.CHROME_WS_CLIENT_JSON ||
  join(homedir(), ".config/dezoomify/secrets/chrome-webstore-oauth-client.json");

function readClient() {
  const mode = (statSync(clientPath).mode & 0o777).toString(8);
  if (process.platform !== "win32" && mode !== "600")
    console.warn(`warn: ${clientPath} has mode ${mode} (run: chmod 600)`);
  let config;
  try {
    config = JSON.parse(readFileSync(clientPath, "utf8"));
  } catch (cause) {
    throw new Error(`Cannot read OAuth client JSON at ${clientPath}`, { cause });
  }
  const client = config?.installed ?? config?.web;
  if (!client?.client_id || !client.client_secret)
    throw new Error("OAuth client JSON needs client_id and client_secret");
  return client;
}

async function authorize({ client_id, client_secret }) {
  const port = Number(process.env.CHROME_WS_LOOPBACK_PORT || 8085);
  const state = randomUUID();
  const server = createServer();
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const redirect_uri = `http://127.0.0.1:${server.address().port}/`;
  const callback = Promise.withResolvers();
  server.on("request", (req, res) => {
    const params = new URL(req.url, redirect_uri).searchParams;
    if (params.get("state") !== state) {
      res.writeHead(400).end("Invalid OAuth state.");
    } else if (params.get("code")) {
      res.end("Code received. You can close this tab.");
      callback.resolve(params.get("code"));
    } else {
      res.end("Authorization failed. Return to the terminal.");
      callback.reject(new Error("Authorization failed"));
    }
  });
  const consent = new URL("https://accounts.google.com/o/oauth2/auth");
  consent.search = new URLSearchParams({
    client_id,
    redirect_uri,
    state,
    scope: "https://www.googleapis.com/auth/chromewebstore",
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
  }).toString();
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  let code;
  try {
    console.log(`Open this URL in a browser signed into the listing owner's account:\n${consent}`);
    code = await Promise.race([
      callback.promise,
      terminal.question("Waiting for callback, or paste the authorization code: "),
    ]);
  } finally {
    terminal.close();
    server.close();
  }
  if (!code) throw new Error("No authorization code received");
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id,
      client_secret,
      code,
      redirect_uri,
      grant_type: "authorization_code",
    }),
    signal: AbortSignal.timeout(30000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Token exchange failed: HTTP ${response.status}`);
  const { refresh_token } = await response.json();
  if (!refresh_token) throw new Error("Token exchange returned no refresh token");
  console.log(`Store this as a release workflow secret:\nCHROME_WS_REFRESH_TOKEN=${refresh_token}`);
}

try {
  switch (process.argv[2] ?? "check") {
    case "check":
      readClient();
      console.log("check: ok (client_id and client_secret present)");
      break;
    case "authorize":
      await authorize(readClient());
      break;
    default:
      throw new Error("usage: node chrome-webstore-oauth.mjs [check|authorize]");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
