const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export const MEMO_PREFIX = "SP-";
export const MEMO_BODY_LENGTH = 8;
export const MEMO_TEXT_LIMIT = 28;

export function makeMemo(existing: Iterable<string> = []): string {
  const taken = new Set(existing);
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const memo = MEMO_PREFIX + randomBody();
    assertMemo(memo);
    if (!taken.has(memo)) return memo;
  }
  throw new Error("Could not allocate a unique invoice memo");
}

export function assertMemo(memo: string): void {
  if (!memo.startsWith(MEMO_PREFIX)) {
    throw new Error(`Memo must start with ${MEMO_PREFIX}`);
  }
  if (Buffer.byteLength(memo, "utf8") > MEMO_TEXT_LIMIT) {
    throw new Error(`Memo exceeds the ${MEMO_TEXT_LIMIT}-byte MEMO_TEXT limit`);
  }
}

function randomBody(): string {
  const bytes = new Uint8Array(MEMO_BODY_LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) {
    out += ALPHABET[byte % ALPHABET.length];
  }
  return out;
}
