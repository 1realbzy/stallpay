"use strict";
// Application-level containment for the disposable rehearsal, not a general sandbox.
const net = require("node:net");
const tls = require("node:tls");
const dns = require("node:dns");
const loopback = host => ["127.0.0.1", "::1", "localhost", "[::1]"].includes(host);
function requireLoopback(host) {
  if (!loopback(host)) throw new Error("External network disabled for the offline rehearsal.");
}
const socketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0] : args;
  const first = options[0];
  const host = typeof first === "object" && first
    ? first.host || first.hostname || (first.path ? "" : "localhost")
    : typeof first === "number" ? (typeof options[1] === "string" ? options[1] : "localhost") : "";
  requireLoopback(host);
  return socketConnect.apply(this, args);
};
const tlsConnect = tls.connect;
tls.connect = function (...args) {
  const opts = args.find(a => a && typeof a === "object");
  const host = opts?.host || opts?.hostname || (typeof args[1] === "string" ? args[1] : "localhost");
  requireLoopback(host);
  return tlsConnect.apply(this, args);
};
const lookup = dns.lookup;
dns.lookup = function (host, ...args) { requireLoopback(host); return lookup.call(this, host, ...args); };
const promisesLookup = dns.promises.lookup;
dns.promises.lookup = function (host, ...args) { requireLoopback(host); return promisesLookup.call(this, host, ...args); };
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const destination = new URL(input instanceof Request ? input.url : input);
  requireLoopback(destination.hostname);
  return originalFetch(input, { ...init, redirect: "error" });
};
