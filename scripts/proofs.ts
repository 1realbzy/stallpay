import { loadProofs, proofsPath } from "../src/proofs.ts";

// Prints the payment proof log kept in data/proofs.json.
const proofs = await loadProofs();
console.log(`${proofs.length} proof record(s) in ${proofsPath}`);
for (const proof of proofs) {
  console.log(
    [
      proof.ledgerClosedAt,
      proof.kind.padEnd(7),
      proof.status.padEnd(11),
      `${proof.amount} ${proof.assetLabel}`.padEnd(16),
      `memo ${proof.memo ?? "(none)"}`.padEnd(20),
      `ledger ${proof.ledger ?? "?"}`,
      proof.explorerUrl,
    ].join("  "),
  );
}
