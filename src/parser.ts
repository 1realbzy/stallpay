import {
  PRODUCTS,
  findProduct,
  lineTotalGhs,
  normalizeName,
  roundCedis,
  type Product,
} from "./catalogue.ts";

export type ItemConfidence = "high" | "low";

export type ParseFlag = {
  code: "unknown_item" | "quantity_unclear" | "total_mismatch" | "llm_review" | "no_items";
  level: "warning";
  message: string;
};

export type UnknownMention = {
  raw: string;
  message: string;
};

export type ParsedItem = {
  productId: string;
  name: string;
  quantity: number;
  unitPriceGhs: number;
  lineTotalGhs: number;
  confidence: ItemConfidence;
  flags: string[];
};

export type ParseResult = {
  ok: boolean;
  items: ParsedItem[];
  amountGhs: number;
  note: string;
  method: "regex" | "llm";
  error?: string;
  mentionedTotalGhs?: number;
  confidence: ItemConfidence;
  needsReview: boolean;
  flags: ParseFlag[];
  unknownMentions: UnknownMention[];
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

const FILLER_WORDS = new Set([
  "hi", "hello", "please", "thanks", "thank", "you", "i", "want", "like", "need",
  "and", "plus", "also", "another", "more", "of", "x", "the", "a", "an", "to",
  "for", "my", "me", "us", "just", "that", "this", "is", "are", "it", "in",
  "bottle", "bottles", "order", "orders", "deliver", "delivery", "send", "sent",
  "can", "you", "tomorrow", "today", "am", "pm", "cedi", "cedis", "ghs", "how",
  "much", "thanks", "think", "some", "here", "there", "address", "location",
]);

const CATALOGUE_PATTERN = cataloguePattern();

export function parseOrderText(text: string): ParseResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return emptyResult("Paste an order first.");
  }

  const counted = mergeItems([
    ...matchNumberThenProduct(trimmed),
    ...matchProductThenNumber(trimmed),
  ]);
  const items = mergeItems([
    ...counted,
    ...matchBareProducts(trimmed, counted),
  ]);

  const mentionedTotalGhs = findMentionedTotal(trimmed);
  const note = leftoverNote(trimmed);
  const unknownMentions = findUnknownMentions(trimmed, items);

  if (items.length === 0 && unknownMentions.length === 0) {
    return finalizeParse(
      {
        ...emptyResult(
          "I could not find any Tropi Twist drinks in that message. Try something like \"2 pineapple and 1 mango\".",
        ),
        note,
        mentionedTotalGhs,
      },
      trimmed,
    );
  }

  if (items.length === 0) {
    return finalizeParse(
      {
        ...emptyResult(
          "I found a possible item that is not in the Tropi Twist catalogue. Check the flags and add the right drink before you confirm.",
        ),
        note,
        mentionedTotalGhs,
        unknownMentions,
      },
      trimmed,
    );
  }

  const amountGhs = roundCedis(items.reduce((sum, item) => sum + item.lineTotalGhs, 0));
  return finalizeParse(
    {
      ok: true,
      items,
      amountGhs,
      note,
      method: "regex",
      mentionedTotalGhs,
      confidence: "high",
      needsReview: false,
      flags: [],
      unknownMentions,
    },
    trimmed,
  );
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
      const priced = itemsFromCatalogue(fallback.items, "llm", fallback.note);
      priced.unknownMentions = regex.unknownMentions;
      priced.mentionedTotalGhs = regex.mentionedTotalGhs ?? fallback.mentionedTotalGhs;
      return finalizeParse(priced, text);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "LLM fallback failed";
    return { ...regex, error: `${regex.error ?? "Parse failed"}. ${message}` };
  }
  return regex;
}

export function itemsFromCatalogue(
  rawItems: { productId?: string; name?: string; quantity?: number; confidence?: ItemConfidence; flags?: string[] }[],
  method: "regex" | "llm",
  note = "",
): ParseResult {
  const items = priceItems(rawItems);
  if (items.length === 0) {
    return emptyResult("No catalogue items came back from the parser.");
  }
  return finalizeParse(
    {
      ok: true,
      items,
      amountGhs: roundCedis(items.reduce((sum, item) => sum + item.lineTotalGhs, 0)),
      note,
      method,
      confidence: "high",
      needsReview: false,
      flags: [],
      unknownMentions: [],
    },
    note,
  );
}

export function priceItems(
  rawItems: { productId?: string; name?: string; quantity?: number; confidence?: ItemConfidence; flags?: string[] }[],
): ParsedItem[] {
  const items: ParsedItem[] = [];
  for (const raw of rawItems) {
    const product = (raw.productId && findProduct(raw.productId)) || (raw.name && findProduct(raw.name));
    const quantity = Number(raw.quantity);
    if (!product || !Number.isInteger(quantity) || quantity <= 0) continue;
    const item = toItem(product, quantity);
    if (raw.confidence === "low") item.confidence = "low";
    if (raw.flags?.length) item.flags = [...raw.flags];
    items.push(item);
  }
  return mergeItems(items);
}

export function finalizeParse(result: ParseResult, text = ""): ParseResult {
  const flags: ParseFlag[] = [...result.flags];
  const unknownMentions = result.unknownMentions ?? [];

  for (const mention of unknownMentions) {
    if (!flags.some((flag) => flag.code === "unknown_item" && flag.message.includes(mention.raw))) {
      flags.push({
        code: "unknown_item",
        level: "warning",
        message: mention.message,
      });
    }
  }

  for (const item of result.items) {
    if (item.flags.includes("quantity_unclear") || item.confidence === "low") {
      flags.push({
        code: "quantity_unclear",
        level: "warning",
        message: `The quantity for ${item.name} was not clear. I put ${item.quantity} — please check it.`,
      });
    }
  }

  if (
    result.ok &&
    result.mentionedTotalGhs !== undefined &&
    result.mentionedTotalGhs !== result.amountGhs
  ) {
    flags.push({
      code: "total_mismatch",
      level: "warning",
      message: `The message mentions GHS ${result.mentionedTotalGhs}, but the catalogue total is GHS ${result.amountGhs}. The invoice will use the catalogue price.`,
    });
  }

  if (result.method === "llm") {
    flags.push({
      code: "llm_review",
      level: "warning",
      message: "This order was read with the optional language model. Check the items before you confirm.",
    });
  }

  if (!result.ok && result.items.length === 0 && unknownMentions.length === 0 && text.trim() === "") {
    flags.push({
      code: "no_items",
      level: "warning",
      message: result.error || "Paste an order first.",
    });
  }

  const unique = uniqueFlags(flags);
  const needsReview = unique.length > 0 || unknownMentions.length > 0;
  return {
    ...result,
    flags: unique,
    unknownMentions,
    confidence: needsReview ? "low" : "high",
    needsReview,
  };
}

function toItem(product: Product, quantity: number, extra?: { confidence?: ItemConfidence; flags?: string[] }): ParsedItem {
  return {
    productId: product.id,
    name: product.name,
    quantity,
    unitPriceGhs: product.priceGhs,
    lineTotalGhs: lineTotalGhs(product.priceGhs, quantity),
    confidence: extra?.confidence ?? "high",
    flags: extra?.flags ? [...extra.flags] : [],
  };
}

function mergeItems(items: ParsedItem[]): ParsedItem[] {
  const byId = new Map<string, ParsedItem>();
  for (const item of items) {
    const previous = byId.get(item.productId);
    if (!previous) {
      byId.set(item.productId, { ...item, flags: [...item.flags] });
      continue;
    }
    const quantity = previous.quantity + item.quantity;
    const confidence = previous.confidence === "high" && item.confidence === "high" ? "high" : "low";
    const flags = Array.from(new Set([...previous.flags, ...item.flags]));
    byId.set(item.productId, toItem(findProduct(item.productId)!, quantity, { confidence, flags }));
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

function matchBareProducts(text: string, already: ParsedItem[]): ParsedItem[] {
  const found = new Set(already.map((item) => item.productId));
  const items: ParsedItem[] = [];
  const pattern = new RegExp(`\\b(?:tropi\\s*twist\\s+)?(${CATALOGUE_PATTERN})\\b`, "gi");
  for (const match of text.matchAll(pattern)) {
    const product = findProduct(match[1]);
    if (!product || found.has(product.id)) continue;
    found.add(product.id);
    items.push(toItem(product, 1, { confidence: "low", flags: ["quantity_unclear"] }));
  }
  return items;
}

function findUnknownMentions(text: string, items: ParsedItem[]): UnknownMention[] {
  const mentions: UnknownMention[] = [];
  const pattern = new RegExp(
    `\\b(${numberToken()})\\s*(?:x|×|of)?\\s*(?:bottles?\\s+of\\s+)?(?:tropi\\s*twist\\s+)?([a-z][a-z]+(?:\\s+[a-z]+)?)\\b`,
    "gi",
  );
  for (const match of text.matchAll(pattern)) {
    const raw = cleanUnknownRaw(match[2]);
    if (!raw) continue;
    mentions.push({
      raw,
      message: `"${raw}" is not in the Tropi Twist catalogue. Remove it or change it to a listed drink before you confirm.`,
    });
  }
  return uniqueMentions(mentions);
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

function isFiller(value: string): boolean {
  return value
    .toLowerCase()
    .split(/\s+/)
    .every((word) => FILLER_WORDS.has(word) || /^(ghs|cedis?|gh₵|gh¢)$/i.test(word));
}


function cleanUnknownRaw(value: string): string | null {
  const words = value
    .trim()
    .split(/\s+/)
    .filter((word) => word && !isFiller(word) && !/^\d+$/.test(word));
  if (words.length === 0) return null;
  const raw = words.join(" ");
  if (!normalizeName(raw)) return null;
  if (findProduct(raw)) return null;
  if (words.some((word) => findProduct(word))) return null;
  return raw;
}

function uniqueMentions(mentions: UnknownMention[]): UnknownMention[] {
  const seen = new Set<string>();
  const out: UnknownMention[] = [];
  for (const mention of mentions) {
    const key = mention.raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mention);
  }
  return out;
}

function uniqueFlags(flags: ParseFlag[]): ParseFlag[] {
  const seen = new Set<string>();
  const out: ParseFlag[] = [];
  for (const flag of flags) {
    const key = `${flag.code}:${flag.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(flag);
  }
  return out;
}

function emptyResult(error: string): ParseResult {
  return {
    ok: false,
    items: [],
    amountGhs: 0,
    note: "",
    method: "regex",
    error,
    confidence: "low",
    needsReview: true,
    flags: [],
    unknownMentions: [],
  };
}
