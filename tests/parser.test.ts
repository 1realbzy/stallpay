import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ghsToXlm } from "../src/catalogue.ts";
import { parseOrder, parseOrderText, priceItems } from "../src/parser.ts";
import { SAMPLE_ORDER } from "../src/sample.ts";

describe("parseOrderText", () => {
  it("parses the East Legon Tropi Twist sample order", () => {
    const result = parseOrderText(SAMPLE_ORDER);
    assert.equal(result.ok, true);
    assert.equal(result.method, "regex");
    assert.deepEqual(
      result.items.map((item) => [item.productId, item.quantity, item.lineTotalGhs]),
      [
        ["pineapple", 2, 30],
        ["mango", 1, 15],
      ],
    );
    assert.equal(result.amountGhs, 45);
    assert.equal(ghsToXlm(result.amountGhs, 15), "3");
    assert.match(result.note.toLowerCase(), /east legon/);
    assert.equal(result.confidence, "high");
    assert.equal(result.needsReview, false);
    assert.equal(result.flags.length, 0);
    assert.equal(result.unknownMentions.length, 0);
  });

  it("reads 2x and word quantities", () => {
    const result = parseOrderText("2x pineapple, two mango and a ginger please");
    assert.equal(result.ok, true);
    assert.equal(result.amountGhs, 75);
    assert.deepEqual(
      result.items.map((item) => [item.productId, item.quantity]),
      [
        ["pineapple", 2],
        ["mango", 2],
        ["ginger", 1],
      ],
    );
  });

  it("reads product-then-number order", () => {
    const result = parseOrderText("watermelon x2 and pineapple 1");
    assert.equal(result.ok, true);
    assert.equal(result.amountGhs, 45);
  });

  it("merges repeated flavours", () => {
    const result = parseOrderText("1 pineapple and another 2 pineapple");
    assert.equal(result.ok, true);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].quantity, 3);
    assert.equal(result.amountGhs, 45);
  });

  it("prices from the catalogue, not a cedi figure in the chat", () => {
    const result = parseOrderText("2 mango please, I think that is 80 cedis");
    assert.equal(result.ok, true);
    assert.equal(result.amountGhs, 30);
    assert.equal(result.mentionedTotalGhs, 80);
  });

  it("rejects an empty or unrelated message", () => {
    assert.equal(parseOrderText("").ok, false);
    assert.equal(parseOrderText("Can you deliver tomorrow?").ok, false);
  });
});

describe("parseOrder", () => {
  it("does not call the LLM when regex already works", async () => {
    let called = false;
    const result = await parseOrder(SAMPLE_ORDER, {
      llm: async () => {
        called = true;
        return null;
      },
    });
    assert.equal(result.method, "regex");
    assert.equal(result.ok, true);
    assert.equal(called, false);
  });

  it("uses the LLM fallback when regex finds nothing and still prices from the catalogue", async () => {
    const result = await parseOrder("the yellow one and the orange one, two of the first", {
      llm: async () => ({
        ok: true,
        method: "llm",
        note: "",
        amountGhs: 999,
        confidence: "high",
        needsReview: false,
        flags: [],
        unknownMentions: [],
        items: [
          {
            productId: "pineapple",
            name: "Tropi Twist Pineapple",
            quantity: 2,
            unitPriceGhs: 15,
            lineTotalGhs: 30,
            confidence: "high",
            flags: [],
          },
        ],
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.method, "llm");
    assert.equal(result.amountGhs, 30);
  });

  it("keeps the regex error when no LLM is configured", async () => {
    const result = await parseOrder("hello only");
    assert.equal(result.ok, false);
    assert.equal(result.method, "regex");
  });
});

describe("parse flags", () => {
  it("flags an unknown item while keeping catalogue drinks", () => {
    const result = parseOrderText("2 pineapple and 1 orange please");
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.items.map((item) => [item.productId, item.quantity]),
      [["pineapple", 2]],
    );
    assert.equal(result.amountGhs, 30);
    assert.equal(result.needsReview, true);
    assert.equal(result.confidence, "low");
    assert.ok(result.unknownMentions.some((mention) => /orange/i.test(mention.raw)));
    assert.ok(result.flags.some((flag) => flag.code === "unknown_item"));
  });

  it("flags a catalogue drink with no quantity as low confidence", () => {
    const result = parseOrderText("I want pineapple please");
    assert.equal(result.ok, true);
    assert.equal(result.items[0].productId, "pineapple");
    assert.equal(result.items[0].quantity, 1);
    assert.equal(result.items[0].confidence, "low");
    assert.ok(result.items[0].flags.includes("quantity_unclear"));
    assert.ok(result.flags.some((flag) => flag.code === "quantity_unclear"));
    assert.equal(result.needsReview, true);
  });

  it("flags a mentioned cedi total that does not match the catalogue", () => {
    const result = parseOrderText("2 mango please, I think that is 80 cedis");
    assert.equal(result.ok, true);
    assert.equal(result.amountGhs, 30);
    assert.equal(result.mentionedTotalGhs, 80);
    assert.ok(result.flags.some((flag) => flag.code === "total_mismatch"));
    assert.equal(result.needsReview, true);
  });
});

describe("priceItems", () => {
  it("reprices seller edits from the catalogue, not from a typed line total", () => {
    const items = priceItems([
      { productId: "pineapple", quantity: 3 },
      { name: "mango", quantity: 1 },
    ]);
    assert.deepEqual(
      items.map((item) => [item.productId, item.quantity, item.lineTotalGhs]),
      [
        ["pineapple", 3, 45],
        ["mango", 1, 15],
      ],
    );
    assert.equal(
      items.reduce((sum, item) => sum + item.lineTotalGhs, 0),
      60,
    );
  });
});
