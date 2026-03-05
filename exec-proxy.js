#!/usr/bin/env node
// Reverse proxy + exec handler.
// Sits on port 4096, proxies everything except POST /exec to AgentAPI on 4097.

const http = require("http");
const { execFile } = require("child_process");

const PROXY_PORT = 4096;
const BACKEND_PORT = 4097;
const DEFAULT_CWD = "/workspace";
const DEFAULT_TIMEOUT = 30000;
const MAX_BUFFER = 10 * 1024 * 1024; // 10 MB

function handleExec(req, res) {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }

    const { command, cwd, timeout } = parsed;
    if (!command) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Missing command" }));
      return;
    }

    execFile(
      "bash",
      ["-c", command],
      {
        cwd: cwd || DEFAULT_CWD,
        timeout: timeout || DEFAULT_TIMEOUT,
        maxBuffer: MAX_BUFFER,
      },
      (err, stdout, stderr) => {
        const exitCode = err ? err.code ?? 1 : 0;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ stdout, stderr, exitCode }));
      },
    );
  });
}

function proxyRequest(req, res) {
  const opts = {
    hostname: "127.0.0.1",
    port: BACKEND_PORT,
    path: req.url,
    method: req.method,
    headers: req.headers,
  };

  const proxyReq = http.request(opts, (proxyRes) => {
    res.writeHead(proxyRes.statusCode, proxyRes.headers);
    proxyRes.pipe(res, { end: true });
  });

  proxyReq.on("error", (err) => {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
  });

  req.pipe(proxyReq, { end: true });
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/exec") {
    handleExec(req, res);
  } else {
    proxyRequest(req, res);
  }
});

server.listen(PROXY_PORT, "0.0.0.0", () => {
  console.log(`exec-proxy listening on port ${PROXY_PORT}, backend on ${BACKEND_PORT}`);
});
