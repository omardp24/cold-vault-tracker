import type { Movement, BalanceResult } from "./types";

const KEY = () => process.env.ETHPLORER_KEY || "freekey";

// Lista de contratos oficiales en Ethereum mainnet para las stablecoins que Cold Vault
// reconoce en assets.ts. El símbolo, los decimales y el precio enviados por un ERC-20
// desconocido no son pruebas de autenticidad: cualquiera puede emitir un "USDT" falso.
// Los contratos no incluidos quedan fuera del portafolio y se conservan en el historial
// como no verificados, para poder auditarlos sin confundirlos con dinero real.
const OFFICIAL_ERC20 = new Map<string, { symbol: string; decimals: number }>([
  ["0xdac17f958d2ee523a2206206994597c13d831ec7", { symbol: "USDT", decimals: 6 }],
  ["0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", { symbol: "USDC", decimals: 6 }],
  ["0x6b175474e89094c44da98b954eedeac495271d0f", { symbol: "DAI", decimals: 18 }],
  ["0xdc035d45d973e3ec169d2276ddab16f1e407384f", { symbol: "USDS", decimals: 18 }],
  ["0x4fabb145d64652a948d72533023f6e7a623c7c53", { symbol: "BUSD", decimals: 18 }],
  ["0x0000000000085d4780b73119b644ae5ecd22b376", { symbol: "TUSD", decimals: 18 }],
  ["0xc5f0f7b66764f6ec8c8dff7ba683102295e16409", { symbol: "FDUSD", decimals: 18 }],
]);

function officialToken(info: any) {
  const address = info?.address;
  return typeof address === "string" ? OFFICIAL_ERC20.get(address.toLowerCase()) : undefined;
}

function tokenAmount(raw: unknown, decimals: number): number | null {
  if ((typeof raw !== "string" && typeof raw !== "number") || String(raw).trim() === "") return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return null;
  const amount = Number(raw) / Math.pow(10, decimals);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

// Ethplorer limita las peticiones por segundo por clave. La app pide todas las wallets a la vez
// (saldo + historial), así que la segunda wallet ETH solía recibir 429 "Request limit is reached"
// y su historial no aparecía en Movimientos ni en el estado de cuenta. Mismo criterio que
// tronFetch(): reintentar con backoff exponencial + jitter. Ethplorer a veces responde el 429
// con HTTP 200 y el error en el cuerpo, por eso se mira también el JSON.
async function ethplorerJson(url: string): Promise<any> {
  const maxAttempts = 5;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { cache: "no-store" });
    const d = res.ok || res.status === 429 ? await res.json().catch(() => null) : null;
    const limited = res.status === 429 || d?.error?.code === 429;
    if (limited && attempt < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, 700 * Math.pow(2, attempt) + Math.random() * 400));
      continue;
    }
    if (!res.ok && !limited) throw new Error(`Ethplorer HTTP ${res.status}`);
    if (!d) throw new Error(`Ethplorer HTTP ${res.status}`);
    if (d.error) throw new Error(d.error.message || "Ethplorer: respuesta inválida");
    return d;
  }
}

export async function getEthBalance(address: string): Promise<BalanceResult> {
  const d = await ethplorerJson(`https://api.ethplorer.io/getAddressInfo/${address}?apiKey=${KEY()}`);
  const tokens: { symbol: string; amount: number; priceUsd?: number }[] = [];
  for (const t of d.tokens || []) {
    const info = t.tokenInfo;
    const official = officialToken(info);
    if (!official) continue;
    const amount = tokenAmount(t.balance, official.decimals);
    if (amount === null) continue;
    const rate = Number(info.price?.rate);
    tokens.push({ symbol: official.symbol, amount, priceUsd: Number.isFinite(rate) && rate > 0 ? rate : undefined });
  }
  return { native: { symbol: "ETH", amount: d.ETH?.balance || 0 }, tokens };
}

export async function getEthHistory(address: string, cursor?: string | null): Promise<import("./types").HistoryPage> {
  const d = await ethplorerJson(`https://api.ethplorer.io/getAddressHistory/${address}?apiKey=${KEY()}&limit=100`);
  const out: Movement[] = [];
  // Ver el comentario equivalente en tron.ts: la clave no depende de la posición en la lista.
  const seenInTx: Record<string, number> = {};
  (d.operations || []).forEach((op: any) => {
    const occ = (seenInTx[op.transactionHash] = (seenInTx[op.transactionHash] ?? -1) + 1);
    const info = op.tokenInfo;
    const official = officialToken(info);
    const decimals = official?.decimals ?? (info ? Number(info.decimals ?? 18) : 18);
    // Conservar las filas de la API (incluidos ceros) para no alterar las claves ni
    // la comprobación de cobertura del historial en los cierres históricos.
    const amount = tokenAmount(op.value, decimals) ?? 0;
    const direction = op.from?.toLowerCase() === address.toLowerCase() ? "out" : "in";
    const counterparty = direction === "out" ? op.to : op.from;
    const symbol = official?.symbol ?? (info ? (typeof info.symbol === "string" ? info.symbol.trim().toUpperCase() || "ERC20" : "ERC20") : "ETH");
    out.push({
      key: `ETH-${op.transactionHash}-${occ}`,
      chain: "ETH",
      txid: op.transactionHash,
      date: op.timestamp ? op.timestamp * 1000 : null,
      direction,
      asset: symbol,
      amount,
      counterparty,
      otherCount: 0,
      explorer: `https://etherscan.io/tx/${op.transactionHash}`,
      verified: info ? !!official : true,
    });
  });
  // Ethplorer no ofrece paginación por cursor en este endpoint gratuito.
  return { movements: out, nextCursor: null };
}
