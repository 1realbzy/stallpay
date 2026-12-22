import express from "express";
import http from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";
import { test } from "node:test";
import { localDemoSecurity, localNotFound, safeHttpError } from "../src/httpSecurity.ts";

test("loopback security headers and mutation protections at HTTP entry point", async () => {
  const app = express();
  app.disable("x-powered-by");
  let port = 0;
  // Set port once the OS assigns the isolated ephemeral port.
  app.use((req, res, next) => localDemoSecurity(port)(req, res, next));
  app.use(express.json({ limit: "32kb" }));
  app.get("/api/health", (_req,res) => { res.json({ok:true}); });
  let written = 0;
  app.post("/api/approve", (_req,res) => { written++; res.json({ok:true}); });
  app.use(localNotFound);
  app.use(safeHttpError);
  const server = http.createServer(app).listen(0,"127.0.0.1");
  await once(server,"listening");
  port = (server.address() as {port:number}).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(base+"/api/health");
    assert.equal(health.status,200);
    assert.equal(health.headers.get("x-powered-by"),null);
    assert.equal(health.headers.get("x-frame-options"),"DENY");
    assert.equal(health.headers.get("x-content-type-options"),"nosniff");
    assert.match(health.headers.get("content-security-policy") ?? "",/frame-ancestors 'none'/);
    assert.equal(health.headers.get("cache-control"),"no-store");
    const post = (headers: Record<string,string>, body="{}") => fetch(base+"/api/approve",{method:"POST",headers,body});
    const cross = await post({"content-type":"application/json",origin:"https://untrusted.invalid"});
    assert.equal(cross.status,403);
    const crossFetch = await post({"content-type":"application/json","sec-fetch-site":"cross-site"});
    assert.equal(crossFetch.status,403);
    assert.equal((await post({"content-type":"text/plain"})).status,415);
    const malformed = await post({"content-type":"application/json"},"{");
    assert.equal(malformed.status,400);
    assert.deepEqual(await malformed.json(),{error:"Invalid JSON request."});
    const big = await post({"content-type":"application/json"},JSON.stringify({a:"x".repeat(40000)}));
    assert.equal(big.status,413);
    assert.equal(written,0);
    assert.equal((await post({"content-type":"application/json",origin:base})).status,200);
    assert.equal((await post({"content-type":"application/json"})).status,200);
    assert.equal(written,2);
    const badHost = await new Promise<number>((resolve,reject) => {
      const r = http.request(base+"/api/health",{headers:{Host:`untrusted.invalid:${port}`}},res=>{res.resume();resolve(res.statusCode ?? 0);});
      r.on("error",reject);r.end();
    });
    assert.equal(badHost,403);
    const missing = await fetch(base+"/.env");
    assert.equal(missing.status,404);
    assert.deepEqual(await missing.json(),{error:"Not found."});
  } finally { await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())); }
});
