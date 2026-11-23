import {
  PRODUCTS,
  findProduct,
  lineTotalGhs,
  roundCedis,
  type Product,
} from "./catalogue.ts";

export type ParsedItem = {
  productId: string;
  name: string;
  quantity: number;
  unitPriceGhs: number;
  lineTotalGhs: number;
};

export type ParseResult = {
  ok: boolean;
  items: ParsedItem[];
  amountGhs: number;
  note: string;
  method: "regex" | "llm";
  error?: string;
  mentionedTotalGhs?: number;
};

const WORD_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
};

const CATALOGUE_PATTERN = cataloguePattern();

export function parseOrderText(text: string): ParseResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return emptyResult("Paste an order first.");
  }

  const items = mergeItems([
    ...matchNumberThenProduct(trimmed),
    ...matchProductThenNumber(trimmed),
  ]);

  const mentionedTotalGhs = findMentionedTotal(trimmed);
  const note = leftoverNote(trimmed);

  if (items.length === 0) {
    return {
      ...emptyResult(
        "I could not find any Tropi Twist drinks in that message. Try something like \"2 pineapple and 1 mango\".",
      ),
      note,
      mentionedTotalGhs,
    };
  }

  const amountGhs = roundCedis(items.reduce((sum, item) => sum + item.lineTotalGhs, 0));
  return {
    ok: true,
    items,
    amountGhs,
    note,
    method: "regex",
    mentionedTotalGhs,
  };
}

export async function parseOrder(
  text: string,
  options: { llm?: (text: string) => Promise<ParseResult | null> } = {},
): Promise<ParseResult> {
  const regex = parseOrderText(text);
  if (regex.ok) return regex;
  if (!options.llm) return regex;

  try {
    const fallback = await options.llm(text);
    if (fallback?.ok && fallback.items.length > 0) {
      return itemsFromCatalogue(fallback.items, "llm", fallback.note);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "LLM fallback failed";
    return { ...regex, error: `${regex.error ?? "Parse failed"}. ${message}` };
  }
  return regex;
}

export function itemsFromCatalogue(
  rawItems: { productId?: string; name?: string; quantity?: number }[],
  method: "regex" | "llm",
  note = "",
): ParseResult {
  const items: ParsedItem[] = [];
  for (const raw of rawItems) {
    const product = (raw.productId && findProduct(raw.productId)) || (raw.name && findProduct(raw.name));
    const quantity = Number(raw.quantity);
    if (!product || !Number.isInteger(quantity) || quantity <= 0) continue;
    items.push(toItem(product, quantity));
  }
  const merged = mergeItems(items);
  if (merged.length === 0) {
    return emptyResult("No catalogue items came back from the parser.");
  }
  return {
    ok: true,
    items: merged,
    amountGhs: roundCedis(merged.reduce((sum, item) => sum + item.lineTotalGhs, 0)),
    note,
    method,
  };
}

function toItem(product: Product, quantity: number): ParsedItem {
  return {
    productId: product.id,
    name: product.name,
    quantity,
    unitPriceGhs: product.priceGhs,
    lineTotalGhs: lineTotalGhs(product.priceGhs, quantity),
  };
}

function mergeItems(items: ParsedItem[]): ParsedItem[] {
  const byId = new Map<string, ParsedItem>();
  for (const item of items) {
    const previous = byId.get(item.productId);
    if (!previous) {
      byId.set(item.productId, { ...item });
      continue;
    }
    const quantity = previous.quantity + item.quantity;
    byId.set(item.productId, toItem(findProduct(item.productId)!, quantity));
  }
  return PRODUCTS.filter((product) => byId.has(product.id)).map((product) => byId.get(product.id)!);
}

function matchNumberThenProduct(text: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  const pattern = new RegExp(
    `\\b(${numberToken()})\\s*(?:x|×|of)?\\s*(?:bottles?\\s+of\\s+)?(?:tropi\\s*twist\\s+)?(${CATALOGUE_PATTERN})\\b`,
    "gi",
  );
  for (const match of text.matchAll(pattern)) {
    const quantity = parseQuantity(match[1]);
    const product = findProduct(match[2]);
    if (quantity && product) items.push(toItem(product, quantity));
  }
  return items;
}

function matchProductThenNumber(text: string): ParsedItem[] {
  const items: ParsedItem[] = [];
  const pattern = new RegExp(
    `\\b(?:tropi\\s*twist\\s+)?(${CATALOGUE_PATTERN})\\s*(?:x|×|:)?\\s*(${numberToken()})\\b`,
    "gi",
  );
  for (const match of text.matchAll(pattern)) {
    const product = findProduct(match[1]);
    const quantity = parseQuantity(match[2]);
    if (quantity && product) items.push(toItem(product, quantity));
  }
  return items;
}

function parseQuantity(raw: string): number | undefined {
  const word = raw.trim().toLowerCase();
  if (word in WORD_NUMBERS) return WORD_NUMBERS[word];
  const num = Number(word);
  if (Number.isInteger(num) && num > 0 && num < 1000) return num;
  return undefined;
}

function findMentionedTotal(text: string): number | undefined {
  const match = text.match(
    /\b(?:ghs|gh₵|gh¢|cedis?|₵)?\s*(\d+(?:\.\d{1,2})?)\s*(?:ghs|gh₵|gh¢|cedis?|₵)\b/i,
  );
  if (!match) return undefined;
  return roundCedis(Number(match[1]));
}

function leftoverNote(text: string): string {
  const delivery = text.match(/\bdeliver(?:y)?(?:\s+to)?\s+([^.,\n]+)/i);
  if (delivery) {
    return delivery[1].replace(/\b(?:thanks|thank you|please)\b/gi, " ").replace(/\s+/g, " ").trim();
  }

  const stripped = text
    .replace(/tropi\s*twist/gi, " ")
    .replace(new RegExp(`\\b(?:${numberToken()})\\b`, "gi"), " ")
    .replace(new RegExp(`\\b(?:${CATALOGUE_PATTERN})\\b`, "gi"), " ")
    .replace(/\b(?:hi|hello|please|thanks|thank you|i want|i'd like|id like|need|and|plus|bottles?|of|x|deliver(?:y| to)?)\b/gi, " ")
    .replace(/[.,!?]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return stripped;
}

function numberToken(): string {
  return "\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve";
}

function cataloguePattern(): string {
  const names = PRODUCTS.flatMap((product) => [product.id, ...product.aliases])
    .map((name) => name.replace(/tropi\s*twist\s*/gi, "").trim())
    .filter(Boolean)
    .map(escapeRegex)
    .sort((a, b) => b.length - a.length);
  return Array.from(new Set(names)).join("|");
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

function emptyResult(error: string): ParseResult {
  return {
    ok: false,
    items: [],
    amountGhs: 0,
    note: "",
    method: "regex",
    error,
  };
}
