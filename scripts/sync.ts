import { syncPayments } from "../src/invoices.ts";

const result = await syncPayments();
console.log("Cursor:", result.cursor || "(start)");
console.log("Summary:", result.summary);
