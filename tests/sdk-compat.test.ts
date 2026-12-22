import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { Horizon, Keypair, Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { buildSponsoredSellerTx } from "../src/sponsorship.ts";

// Exercise SDK v16's Horizon AccountResponse (now TransactionSource, not Account)
// with a synthetic loopback HTTP fixture. No external network or real funds.
test("SDK v16 loads a Horizon transaction source and builds the sponsored seller transaction", async () => {
  const sponsor = Keypair.random();
  const seller = Keypair.random();
  const server = createServer((req, res) => {
    if (req.url !== `/accounts/${sponsor.publicKey()}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      _links: {}, id: sponsor.publicKey(), account_id: sponsor.publicKey(),
      paging_token: "42", sequence: "42", balances: [{ asset_type: "native", balance: "100.0000000" }],
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const horizon = new Horizon.Server(`http://127.0.0.1:${address.port}`, { allowHttp: true });
    const account = await horizon.loadAccount(sponsor.publicKey());
    assert.equal(account.sequenceNumber(), "42");
    const tx = buildSponsoredSellerTx({ sponsor: account, sellerPublicKey: seller.publicKey(), networkPassphrase: Networks.TESTNET });
    tx.sign(sponsor, seller);
    const decoded = TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET);
    assert.ok(decoded instanceof Transaction);
    assert.equal(decoded.sequence, "43");
    assert.equal(account.sequenceNumber(), "43");
    assert.equal(decoded.source, sponsor.publicKey());
    assert.deepEqual(decoded.operations.map((op) => op.type), ["beginSponsoringFutureReserves", "createAccount", "changeTrust", "endSponsoringFutureReserves"]);
    assert.equal(decoded.signatures.length, 2);
    assert.equal(decoded.hash().toString("hex"), tx.hash().toString("hex"));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
