export function buildSep7PayUri(options: {
  destination: string;
  amount: string;
  memo: string;
  memoType?: string;
  assetCode?: string;
  assetIssuer?: string;
}): string {
  const params = new URLSearchParams();
  params.set("destination", options.destination);
  params.set("amount", options.amount);
  params.set("memo", options.memo);
  params.set("memo_type", options.memoType ?? "MEMO_TEXT");
  if (options.assetCode && options.assetCode !== "XLM") {
    params.set("asset_code", options.assetCode);
    if (options.assetIssuer) params.set("asset_issuer", options.assetIssuer);
  }
  // URLSearchParams encodes spaces as '+', which is fine for query strings,
  // but SEP-7 URIs are clearer with %20-style encoding and no extra charset noise.
  const query = params
    .toString()
    .replace(/\+/g, "%20");
  return `web+stellar:pay?${query}`;
}

export function buildSep7TxUri(options: {
  xdr: string;
  networkPassphrase?: string;
}): string {
  const params = new URLSearchParams();
  params.set("xdr", options.xdr);
  if (options.networkPassphrase) {
    params.set("network_passphrase", options.networkPassphrase);
  }
  const query = params.toString().replace(/\+/g, "%20");
  return `web+stellar:tx?${query}`;
}
