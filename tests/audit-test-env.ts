import { randomBytes } from "node:crypto";
// Tests use isolated temporary SQLite data and a synthetic independent key.
// Explicit subprocess fixtures inherit this value; no runtime fallback.
process.env.STALLPAY_AUDIT_KEY ??= randomBytes(32).toString("base64");
