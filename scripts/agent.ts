import { requireSecrets } from "../src/config.ts";
import { runAgentOnce } from "../src/agent.ts";
import { syncPayments } from "../src/invoices.ts";

requireSecrets();

const sync = await syncPayments();
console.log(`Horizon sync: ${sync.summary.invoices} invoices, ${sync.summary.underpaid} underpaid, ${sync.summary.overpaid} overpaid, ${sync.summary.unmatchedPayments} unmatched.`);

const result = await runAgentOnce();
console.log(`Agent run at ${result.ranAt}: observed ${result.observed}, proposed ${result.proposed}, noops ${result.noops}.`);
for (const proposal of result.proposals) {
  console.log(`  ${proposal.status.padEnd(8)}  ${proposal.type.padEnd(16)}  ${proposal.reason}`);
}
if (result.proposals.length === 0) {
  console.log("  No new proposals. Pending work stays in the approval queue.");
}
