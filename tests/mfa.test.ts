import assert from "node:assert/strict";
import { test } from "node:test";
import { generateRecoveryCodes,generateTotpSecret,matchTotp,totpCode } from "../src/mfa.ts";

test("TOTP matches RFC 6238 SHA-1 test vector truncated to six digits",()=>{
 const secret="GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
 assert.equal(totpCode(secret,59_000),"287082");
 assert.equal(matchTotp(secret,"287082",59_000),1);
 assert.equal(matchTotp(secret,"287082",59_000,1),undefined);
 assert.equal(matchTotp(secret,"287082",60_000),1);
 assert.equal(matchTotp(secret,"287082",91_000),undefined);
});
test("MFA provisioning uses unique Base32 secret and eight high-entropy recovery codes",()=>{
 const secret=generateTotpSecret();
 assert.match(secret,/^[A-Z2-7]{32}$/);
 assert.notEqual(generateTotpSecret(),secret);
 const codes=generateRecoveryCodes();
 assert.equal(new Set(codes).size,8);
 assert.ok(codes.every(code=>/^[A-Za-z0-9_-]{24}$/.test(code)));
 assert.equal(matchTotp(secret,123456),undefined);
 assert.equal(matchTotp(secret,"1234567"),undefined);
});
