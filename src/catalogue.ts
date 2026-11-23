export type Product = {
  id: string;
  name: string;
  aliases: string[];
  priceGhs: number;
};

export const PRODUCTS: Product[] = [
  {
    id: "pineapple",
    name: "Tropi Twist Pineapple",
    aliases: ["pineapple", "pine", "tropi twist pineapple", "tropitwist pineapple"],
    priceGhs: 15,
  },
  {
    id: "mango",
    name: "Tropi Twist Mango",
    aliases: ["mango", "tropi twist mango", "tropitwist mango"],
    priceGhs: 15,
  },
  {
    id: "ginger",
    name: "Tropi Twist Ginger",
    aliases: ["ginger", "tropi twist ginger", "tropitwist ginger"],
    priceGhs: 15,
  },
  {
    id: "watermelon",
    name: "Tropi Twist Watermelon",
    aliases: [
      "watermelon",
      "water melon",
      "water-melon",
      "tropi twist watermelon",
      "tropitwist watermelon",
    ],
    priceGhs: 15,
  },
];

export const DEFAULT_GHS_PER_XLM = 15;

export function findProduct(raw: string): Product | undefined {
  const needle = normalizeName(raw);
  if (!needle) return undefined;
  return PRODUCTS.find((product) => {
    if (normalizeName(product.id) === needle) return true;
    if (normalizeName(product.name) === needle) return true;
    return product.aliases.some((alias) => normalizeName(alias) === needle);
  });
}

export function normalizeName(value: string): string {
  return value
    .toLowerCase()
    .replace(/tropi\s*twist/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function lineTotalGhs(unitPriceGhs: number, quantity: number): number {
  return roundCedis(unitPriceGhs * quantity);
}

export function roundCedis(value: number): number {
  return Math.round(value * 100) / 100;
}

export function ghsToXlm(amountGhs: number, ghsPerXlm: number): string {
  if (ghsPerXlm <= 0) throw new Error("GHS_PER_XLM must be greater than zero");
  const xlm = amountGhs / ghsPerXlm;
  return formatXlm(xlm);
}

export function formatXlm(value: number | string): string {
  const asNumber = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(asNumber) || asNumber < 0) {
    throw new Error("Invalid XLM amount");
  }
  return asNumber.toFixed(7).replace(/\.?0+$/, (match) => {
    // Keep at least one digit after a zero amount? Stellar accepts "1" or "1.0000000".
    // Use a clean decimal string with up to 7 places, trimming trailing zeros but
    // leaving a leading integer ("3" not "3.").
    return match.startsWith(".") ? "" : match;
  });
}

// The trim above can turn 3.0000000 into "3", which is valid.
// 1.5000000 becomes "1.5". Good.

export function toStroops(amount: string | number): bigint {
  const text = typeof amount === "number" ? formatXlm(amount) : amount.trim();
  if (!/^\d+(\.\d+)?$/.test(text)) {
    throw new Error(`Invalid amount: ${amount}`);
  }
  const [whole, frac = ""] = text.split(".");
  if (frac.length > 7) {
    throw new Error(`Amount has more than 7 decimal places: ${amount}`);
  }
  const padded = (frac + "0000000").slice(0, 7);
  return BigInt(whole) * 10_000_000n + BigInt(padded);
}

export function compareXlm(a: string | number, b: string | number): number {
  const left = toStroops(a);
  const right = toStroops(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function addXlm(a: string | number, b: string | number): string {
  const sum = toStroops(a) + toStroops(b);
  const whole = sum / 10_000_000n;
  const frac = (sum % 10_000_000n).toString().padStart(7, "0");
  return formatXlm(`${whole.toString()}.${frac}`);
}
