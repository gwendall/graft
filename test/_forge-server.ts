import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * Standalone Git Smart HTTP Forge & Corporate HTTP Forward Proxy simulator process.
 * Runs in its own OS process so synchronous `execFileSync("git", ...)` calls in the test runner
 * never block the simulated server's event loop (works identically across Node, Bun, Linux, macOS, and Windows).
 */

const mode = process.argv[2]; // "forge" | "proxy"
const configJson = process.argv[3] || "{}";
const config = JSON.parse(configJson);

function findGitHttpBackend() {
  const execPath = execFileSync("git", ["--exec-path"], {
    cwd: os.tmpdir(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const candidates =
    process.platform === "win32"
      ? [path.join(execPath, "git-http-backend.exe"), path.join(execPath, "git-http-backend")]
      : [path.join(execPath, "git-http-backend")];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`git-http-backend not found in ${execPath}`);
}

if (mode === "proxy") {
  let proxiedRequests = 0;
  const server = http.createServer((clientReq, clientRes) => {
    clientReq.on("error", () => {});
    clientRes.on("error", () => {});
    if (clientReq.url === "/__proxy_stats") {
      clientRes.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      clientRes.end(JSON.stringify({ proxiedRequests }));
      return;
    }
    proxiedRequests += 1;
    let target;
    try {
      target = new URL(clientReq.url || "");
    } catch {
      clientRes.writeHead(400, { Connection: "close" });
      clientRes.end("Bad Proxy URL\n");
      return;
    }
    const forwardHeaders = { ...clientReq.headers };
    delete forwardHeaders["proxy-connection"];
    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: clientReq.method,
        headers: forwardHeaders,
        agent: false,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      },
    );
    upstreamReq.on("error", (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { Connection: "close" });
        clientRes.end(String(err));
      }
    });
    clientReq.pipe(upstreamReq);
  });
  server.keepAliveTimeout = 60_000;

  server.keepAliveTimeout = 60_000;
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    process.stdout.write(`${JSON.stringify({ port, url: `http://127.0.0.1:${port}` })}\n`);
  });
} else {
  const backendBin = findGitHttpBackend();
  const reposRoot = config.reposRoot;
  const pathPrefix = config.pathPrefix || "";
  const requireBasicAuth = config.requireBasicAuth || null;
  const requests: Array<{ method?: string; url: string; authOk: boolean; gitProtocol: string | string[] }> = [];

  const server = http.createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    const rawUrl = req.url || "/";
    if (rawUrl === "/__forge_stats") {
      res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
      res.end(JSON.stringify({ requests }));
      return;
    }
    const qIdx = rawUrl.indexOf("?");
    let pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const query = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);

    let authOk = true;
    let remoteUser = "";
    if (requireBasicAuth) {
      const authHeader = String(req.headers.authorization || "");
      const expected = Buffer.from(`${requireBasicAuth.user}:${requireBasicAuth.token}`).toString("base64");
      if (authHeader !== `Basic ${expected}`) {
        authOk = false;
        requests.push({ method: req.method, url: rawUrl, authOk: false, gitProtocol: req.headers["git-protocol"] || "" });
        res.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="Graft Simulated Forge"',
          "Content-Type": "text/plain",
        });
        res.end("Unauthorized\n");
        return;
      }
      remoteUser = requireBasicAuth.user;
    }

    if (pathPrefix) {
      if (!pathname.startsWith(pathPrefix)) {
        res.writeHead(404);
        res.end("Not Found\n");
        return;
      }
      pathname = pathname.slice(pathPrefix.length) || "/";
    }

    requests.push({ method: req.method, url: rawUrl, authOk, gitProtocol: req.headers["git-protocol"] || "" });

    const cgiEnv = {
      ...process.env,
      GIT_PROJECT_ROOT: reposRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(pathname),
      QUERY_STRING: query,
      REQUEST_METHOD: req.method || "GET",
      CONTENT_TYPE: req.headers["content-type"] || "",
      CONTENT_LENGTH: req.headers["content-length"] || "",
      REMOTE_USER: remoteUser,
      HTTP_GIT_PROTOCOL: String(req.headers["git-protocol"] || ""),
    };

    const cgi = spawn(backendBin, [], { env: cgiEnv, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (d) => chunks.push(d));
    cgi.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
    cgi.on("close", () => {
      const full = Buffer.concat(chunks);
      let sepIdx = full.indexOf(Buffer.from("\r\n\r\n"));
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = full.indexOf(Buffer.from("\n\n"));
        sepLen = 2;
      }
      if (sepIdx === -1) {
        res.writeHead(500);
        res.end("Malformed CGI response from git-http-backend");
        return;
      }
      const headerText = full.subarray(0, sepIdx).toString("utf8");
      const body = full.subarray(sepIdx + sepLen);
      let statusCode = 200;
      const headers: Record<string, string> = {};
      for (const line of headerText.split(/\r?\n/)) {
        const colon = line.indexOf(":");
        if (colon === -1) continue;
        const k = line.slice(0, colon).trim();
        const v = line.slice(colon + 1).trim();
        if (k.toLowerCase() === "status") {
          const parsed = Number.parseInt(v, 10);
          if (Number.isFinite(parsed)) statusCode = parsed;
        } else {
          headers[k] = v;
        }
      }
      res.writeHead(statusCode, headers);
      res.end(body);
    });

    req.pipe(cgi.stdin);
  });

  server.keepAliveTimeout = 60_000;
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    process.stdout.write(`${JSON.stringify({ port, baseUrl: `http://127.0.0.1:${port}${pathPrefix}` })}\n`);
  });
}
