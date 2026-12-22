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
// Demo FX only: Ghana cedis per 1 testnet USDC. Not a live market rate.
export const DEFAULT_GHS_PER_USDC = 12;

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
  return asNumber.toFixed(7).replace(/0+$/, "").replace(/\.$/, "");
}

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
  return stroopsToDecimal(sum);
}

export function subtractXlm(left: string | number, right: string | number): string {
  const diff = toStroops(left) - toStroops(right);
  if (diff < 0n) {
    throw new Error("subtractXlm would be negative");
  }
  return stroopsToDecimal(diff);
}

// Do not convert exact ledger units back through Number: near Stellar's
// int64 amount boundary a floating-point round trip can lose stroops.
function stroopsToDecimal(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

export function xlmToGhs(amountXlm: string | number, ghsPerXlm: number): number {
  if (ghsPerXlm <= 0) throw new Error("GHS_PER_XLM must be greater than zero");
  const stroops = toStroops(amountXlm);
  const rateHundredths = BigInt(Math.round(ghsPerXlm * 100));
  const roundedCediHundredths = (stroops * rateHundredths + 5_000_000n) / 10_000_000n;
  return Number(roundedCediHundredths) / 100;
}

export function publicCatalogue(): { id: string; name: string; priceGhs: number }[] {
  return PRODUCTS.map((product) => ({
    id: product.id,
    name: product.name,
    priceGhs: product.priceGhs,
  }));
}
