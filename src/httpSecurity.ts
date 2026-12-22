import { randomBytes } from "node:crypto";
import type { ErrorRequestHandler, RequestHandler } from "express";

// Loopback is the local demo trust boundary. A DNS-rebinding Host or a
// cross-origin browser must not gain access to financial mutations simply
// because the app listens on 127.0.0.1. This is not user authentication.
export function localDemoSecurity(port: number): RequestHandler {
  const hosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`]);
  if (port === 80) { hosts.add("localhost"); hosts.add("127.0.0.1"); }
  return (req, res, next) => {
    const nonce = randomBytes(18).toString("base64");
    res.locals.cspNonce = nonce;
    const mockPage = req.path === "/mock-anchor/sep24/webapp";
    const nonceSource = mockPage ? ` 'nonce-${nonce}'` : "";
    res.set({
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'self'${nonceSource}`,
        `style-src 'self'${nonceSource}`,
        "img-src 'self' data:", "font-src 'self'", "connect-src 'self'",
        "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
        "form-action 'self'", "worker-src 'none'", "manifest-src 'self'",
      ].join("; "),
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    });
    if (req.path.startsWith("/api/") || req.path.startsWith("/mock-anchor/")) {
      res.set("Cache-Control", "no-store");
    }
    const host = req.get("host")?.toLowerCase() ?? "";
    if (!hosts.has(host)) {
      res.status(403).json({ error: "Use the local StallPay address." });
      return;
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.get("origin");
      const fetchSite = req.get("sec-fetch-site");
      if ((origin && origin !== `http://${host}`) ||
          (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none")) {
        res.status(403).json({ error: "Cross-origin mutations are not allowed." });
        return;
      }
      // Reject simple form/text POSTs. Empty JSON-free CLI requests are
      // preserved for endpoints such as /api/sync.
      const hasBody = req.get("transfer-encoding") || Number(req.get("content-length") ?? 0) > 0;
      if (hasBody && !req.is("application/json")) {
        res.status(415).json({ error: "Use application/json for request bodies." });
        return;
      }
    }
    next();
  };
}

// Static 404s and invalid bodies should never expose source paths, stack
// traces or raw financial/provider payloads.
export const localNotFound: RequestHandler = (_req, res) => {
  res.status(404).json({ error: "Not found." });
};
export const safeHttpError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const type = (error as { type?: string }).type;
  if (type === "entity.parse.failed") {
    res.status(400).json({ error: "Invalid JSON request." });
    return;
  }
  if (type === "entity.too.large") {
    res.status(413).json({ error: "Request body is too large." });
    return;
  }
  // Avoid serializing the error; it may contain a request body or token.
  res.status(500).json({ error: "Unexpected server error." });
};
