import { PRODUCTS, findProduct } from "./catalogue.ts";
import { itemsFromCatalogue, type ParseResult } from "./parser.ts";

type LlmConfig = {
  apiKey?: string;
  apiUrl?: string;
  model?: string;
};

export function llmEnabled(config: LlmConfig): boolean {
  return Boolean(config.apiKey);
}

export async function parseWithLlm(text: string, config: LlmConfig): Promise<ParseResult | null> {
  if (!config.apiKey) return null;

  const catalogue = PRODUCTS.map((product) => ({
    productId: product.id,
    name: product.name,
    aliases: product.aliases,
    priceGhs: product.priceGhs,
  }));

  const body = {
    model: config.model || "gpt-4o-mini",
    temperature: 0,
    messages: [
      {
        role: "system",
        content:
          "Extract juice order items from a WhatsApp message. Use only productId values from the catalogue. Return JSON of the form {\"items\":[{\"productId\":\"pineapple\",\"quantity\":2}],\"note\":\"\"}. Ignore prices the customer mentions. If nothing in the catalogue is present, return {\"items\":[],\"note\":\"\"}.",
      },
      {
        role: "user",
        content: JSON.stringify({ catalogue, message: text }),
      },
    ],
  };

  const response = await fetch(config.apiUrl || "https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`LLM request failed (${response.status})`);
  }

  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
  };
  const content = data.choices?.[0]?.message?.content;
  if (!content) return null;

  const parsed = extractJson(content);
  if (!parsed) return null;

  const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
  const note = typeof parsed.note === "string" ? parsed.note : "";
  const known = rawItems.filter((item) => findProduct(String(item.productId ?? item.name ?? "")));
  return itemsFromCatalogue(known, "llm", note);
}

function extractJson(content: string): { items?: { productId?: string; name?: string; quantity?: number }[]; note?: string } | null {
  const fence = content.match(/\{[\s\S]*\}/);
  if (!fence) return null;
  try {
    return JSON.parse(fence[0]) as { items?: { productId?: string; quantity?: number }[]; note?: string };
  } catch {
    return null;
  }
}
