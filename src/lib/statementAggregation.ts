import { FIXED_STABLECOINS } from "./assets";
import { fmtAmt } from "./format";
import { detectSwaps, type SwapPair } from "./swaps";
import type { Aliado, Chain, Classification, Holding, Movement, Wallet } from "@/components/coldvault/shared";
import type {
  StatementInput, StatementWalletRow, StatementWalletBlock, StatementAliadoGroup,
  StatementDetailMovement, StatementFeeRow, StatementInternalRow, StatementUnclassifiedRow, StatementSwapRow,
} from "./statementPdf";

// Reimplementación pura (sin hooks/estado de React) de la lógica de clasificación que
// ColdVault.tsx ya usa en el cliente (effectiveAliadoId, isInternalTransfer, etc.) — para
// poder armar un StatementInput también server-side (reporte mensual por correo) sin
// duplicar ni divergir de esas reglas. El export bajo demanda del cliente sigue con su
// propia lógica tal cual estaba (usa sus filtros de UI activos, que este cálculo no conoce);
// esto se usa solo para el reporte automático, que arma su propio conjunto de movimientos
// por rango de fecha en vez de por filtros de pantalla.

export function findAliadoByAddress(aliados: Aliado[], addr: string | null): Aliado | undefined {
  if (!addr) return undefined;
  const a = addr.toLowerCase();
  return aliados.find((al) => al.addresses.some((x) => x.address.toLowerCase() === a));
}

export function findOwnWallet(wallets: Wallet[], chain: Chain, addr: string | null): Wallet | undefined {
  if (!addr) return undefined;
  const a = addr.toLowerCase();
  return wallets.find((w) => w.chain === chain && w.address.toLowerCase() === a);
}

export function effectiveAliadoId(m: Movement, classifications: Record<string, Classification>, aliados: Aliado[]): string | null {
  return classifications[m.key]?.aliadoId ?? findAliadoByAddress(aliados, m.counterparty)?.id ?? null;
}
export function effectiveConcepto(m: Movement, classifications: Record<string, Classification>): string {
  return classifications[m.key]?.concepto ?? "";
}
export function effectiveIsFee(m: Movement, classifications: Record<string, Classification>): boolean {
  return !!classifications[m.key]?.isFee;
}
export function isInternalTransfer(m: Movement, wallets: Wallet[]): boolean {
  return !!findOwnWallet(wallets, m.chain, m.counterparty);
}
export function nameFor(id: string, aliados: Aliado[]): string {
  return id === "sin_clasificar" ? "Sin clasificar" : aliados.find((a) => a.id === id)?.name || "—";
}
// Se prioriza el precio en vivo del lookup (ya valorado a precio de mercado real); el $1 fijo
// es solo respaldo cuando no hay lookup para ese activo (mismo criterio que safePrice() en ColdVault.tsx).
export function safePrice(m: Movement, priceLookup: Record<string, number | null>): number | null {
  if (!m.verified) return null;
  if (priceLookup[m.asset] != null) return priceLookup[m.asset];
  if (FIXED_STABLECOINS.has(m.asset.toUpperCase())) return 1;
  return null;
}

/** Swaps con las mismas reglas en la app y en el estado de cuenta. Un movimiento ya asignado a un
 * aliado SÍ puede ser parte de un swap: el caso real que motivó esto (100 USDT → TRX vía el swap de
 * Ledger) estaba clasificado a mano como aliado "Swap Ledger", y la dirección de depósito del
 * servicio de cambio estaba además cargada en varios aliados. Solo se excluye lo marcado como comisión. */
export function findSwaps(movements: Movement[], wallets: Wallet[], _aliados: Aliado[], classifications: Record<string, Classification>, priceLookup: Record<string, number | null>): Map<string, SwapPair> {
  return detectSwaps(
    movements as any, wallets as any,
    (m) => safePrice(m as Movement, priceLookup),
    (m) => effectiveIsFee(m as Movement, classifications),
  );
}

export interface StatementAggregationInput {
  wallets: Wallet[];
  aliados: Aliado[];
  classifications: Record<string, Classification>;
  movements: Movement[]; // ya acotados por quien llama (rango de fecha del reporte)
  priceLookup: Record<string, number | null>;
  holdings: Holding[];
  total: number;
  incompleteWallets: string[];
  generatedBy: string;
  dateFrom?: string;
  dateTo?: string;
  /** Saldo actual (en vivo, hoy) de cada wallet en USD — walletId -> usd. Con esto se deriva el
   * "saldo anterior" (saldo actual menos el neto del período, mismo precio de hoy para ambos) que
   * se muestra en el estado de cuenta, para que un período con más salidas que entradas no se vea
   * como si la wallet hubiese quedado en negativo (ver PortfolioBreakdown.perWallet). Si una wallet
   * no tiene dato (falló su lectura en vivo), sus saldos anterior/actual salen null.
   */
  walletBalances: Record<string, number | null>;
  /** Wallets que salen en el documento (las elegidas en el filtro). Sin esto, todas. `wallets` sigue
   * siendo la lista completa para reconocer transferencias internas hacia una wallet no incluida. */
  walletIds?: string[];
  /** false = omitir las wallets sin movimientos (estado de cuenta de un solo aliado). Por defecto, true. */
  includeEmptyWallets?: boolean;
}

const CHAIN_LABEL: Record<Chain, string> = { BTC: "Bitcoin", ETH: "Ethereum", TRON: "Tron" };

function detailRow(m: Movement, classifications: Record<string, Classification>, priceLookup: Record<string, number | null>): StatementDetailMovement {
  const px = safePrice(m, priceLookup);
  return {
    date: m.date, direction: m.direction, amount: m.amount, asset: m.asset,
    counterparty: m.counterparty, txid: m.txid, concepto: effectiveConcepto(m, classifications),
    usd: px !== null ? px * m.amount : null,
  };
}

export function buildStatementData(input: StatementAggregationInput): StatementInput {
  const { wallets, aliados, classifications, priceLookup, holdings, total, incompleteWallets, generatedBy, dateFrom, dateTo, walletBalances, walletIds, includeEmptyWallets = true } = input;
  // Un token no verificado es auditable desde Movimientos, pero no es una partida contable.
  // Excluirlo ANTES de agrupar y exportar impide que un monto falso salga incluso sin valor USD.
  const movements = input.movements.filter((m) => m.verified);
  const shownWallets = walletIds && walletIds.length > 0 ? wallets.filter((w) => walletIds.includes(w.id)) : wallets;

  const flowSummary = { inUsd: 0, outUsd: 0, feeUsd: 0 };
  const aliadoSummary: Record<string, { id: string; assets: Record<string, number>; count: number; usdApprox: number }> = {};
  const aliadoSummaryIn: Record<string, { id: string; assets: Record<string, number>; count: number; usdApprox: number }> = {};

  // Por wallet: movimientos de flujo (no internos, no comisión) agrupados por aliado — es la
  // "Detalle por wallet y aliado" del diseño. Los sin clasificar quedan aparte (ver abajo), no
  // se mezclan en este agrupamiento porque no tienen nombre bajo el cual agruparse.
  const perWallet: Record<string, { movs: Movement[]; groups: Record<string, Movement[]> }> = {};
  const ensureWallet = (id: string) => (perWallet[id] ||= { movs: [], groups: {} });

  const feeMovs: Movement[] = [];
  const internalMovs: Movement[] = [];
  const unclassifiedMovs: Movement[] = [];
  const swapMap = findSwaps(movements, wallets, aliados, classifications, priceLookup);
  // Internas y swaps no son flujo, pero sí mueven el saldo de cada wallet: sin esto el "saldo
  // anterior" de la wallet que envió quedaba por debajo del real (y el de la que recibió, por encima).
  const otherNetByWallet: Record<string, number> = {};
  const walletIdOf = (m: Movement) => wallets.find((w) => w.label === m.walletLabel)?.id || m.walletLabel || "—";

  movements.forEach((m) => {
    if (isInternalTransfer(m, wallets) || swapMap.has(m.key)) {
      const px = safePrice(m, priceLookup);
      const id = walletIdOf(m);
      otherNetByWallet[id] = (otherNetByWallet[id] || 0) + (px ? px * m.amount : 0) * (m.direction === "in" ? 1 : -1);
      if (!swapMap.has(m.key)) internalMovs.push(m);
      return;
    }
    const px = safePrice(m, priceLookup);
    const usd = px ? px * m.amount : 0;
    if (effectiveIsFee(m, classifications)) { flowSummary.feeUsd += usd; feeMovs.push(m); return; }
    if (m.direction === "out") flowSummary.outUsd += usd; else flowSummary.inUsd += usd;

    const walletId = walletIdOf(m);
    const bucket = ensureWallet(walletId);
    bucket.movs.push(m);

    const aliadoId = effectiveAliadoId(m, classifications, aliados);
    if (!aliadoId) { unclassifiedMovs.push(m); }
    else {
      const name = nameFor(aliadoId, aliados);
      (bucket.groups[name] ||= []).push(m);
    }

    const sumBucket = m.direction === "out" ? aliadoSummary : aliadoSummaryIn;
    const id = aliadoId || "sin_clasificar";
    sumBucket[id] = sumBucket[id] || { id, assets: {}, count: 0, usdApprox: 0 };
    sumBucket[id].assets[m.asset] = (sumBucket[id].assets[m.asset] || 0) + m.amount;
    sumBucket[id].count += 1;
    if (px) sumBucket[id].usdApprox += px * m.amount;
  });

  const summaryRows = Object.values(aliadoSummary).sort((a, b) => b.usdApprox - a.usdApprox);
  const summaryRowsIn = Object.values(aliadoSummaryIn).sort((a, b) => b.usdApprox - a.usdApprox);

  const walletRows: StatementWalletRow[] = [];
  const walletBlocks: StatementWalletBlock[] = [];
  // Todas las wallets incluidas salen en el documento aunque no hayan tenido movimientos en el período:
  // con su saldo actual y la nota de que no hubo movimientos (antes desaparecían del estado de cuenta).
  shownWallets.forEach((w) => {
    const entry = perWallet[w.id] || { movs: [], groups: {} };
    const otherNetUsd = otherNetByWallet[w.id] || 0;
    const onlyOther = entry.movs.length === 0 && w.id in otherNetByWallet;
    if (!includeEmptyWallets && entry.movs.length === 0 && !onlyOther) return;
    const note = entry.movs.length > 0 ? undefined : onlyOther
      ? "Sin entradas ni salidas en este período; solo transferencias internas o cambios de moneda (ver «Partidas fuera del flujo»)."
      : "Sin movimientos en este período.";
    let inUsd = 0, outUsd = 0;
    entry.movs.forEach((m) => { const px = safePrice(m, priceLookup); const usd = px ? px * m.amount : 0; if (m.direction === "out") outUsd += usd; else inUsd += usd; });

    const groups: StatementAliadoGroup[] = Object.entries(entry.groups).map(([name, movs]) => {
      let gIn = 0, gOut = 0;
      const assetsNet: Record<string, number> = {};
      movs.forEach((m) => {
        const px = safePrice(m, priceLookup);
        const usd = px ? px * m.amount : 0;
        if (m.direction === "out") gOut += usd; else gIn += usd;
        assetsNet[m.asset] = (assetsNet[m.asset] || 0) + (m.direction === "out" ? -m.amount : m.amount);
      });
      return {
        name,
        movs: movs.map((m) => detailRow(m, classifications, priceLookup)),
        inUsd: gIn, outUsd: gOut, netUsd: gIn - gOut,
        assetsNetLabel: Object.entries(assetsNet).map(([a, v]) => `${v >= 0 ? "+" : "−"}${fmtAmt(Math.abs(v))} ${a}`).join("  ·  "),
      };
    }).sort((a, b) => b.movs.length - a.movs.length);

    // Saldo anterior derivado hacia atrás desde el saldo actual real (ambos al precio de hoy, mismo
    // criterio que el resto del documento): así el saldo actual nunca puede salir negativo (es el
    // saldo real de la wallet), y el saldo anterior explica de dónde salió lo que se gastó de más
    // este período frente a lo que entró.
    const closingUsd = walletBalances[w.id] ?? null;
    const openingUsd = closingUsd !== null ? closingUsd - inUsd + outUsd - otherNetUsd : null;

    walletRows.push({
      walletId: w.id, label: w.label, chainLabel: CHAIN_LABEL[w.chain], aliadoCount: groups.length, movCount: entry.movs.length,
      inUsd, outUsd, netUsd: inUsd - outUsd, otherNetUsd, openingUsd, closingUsd,
    });
    walletBlocks.push({ walletId: w.id, label: w.label, chainLabel: CHAIN_LABEL[w.chain], address: w.address, inUsd, outUsd, netUsd: inUsd - outUsd, openingUsd, closingUsd, groups, note });
  });

  // Transferencias internas: la misma tx aparece dos veces (una vez por wallet involucrada,
  // "out" en el origen e "in" en el destino) porque cada wallet trae su historial por separado.
  // Se agrupan por txid para mostrar una sola fila origen→destino, no las dos por separado.
  const internalByTx: Record<string, Movement[]> = {};
  internalMovs.forEach((m) => { (internalByTx[m.txid] ||= []).push(m); });
  const internals: StatementInternalRow[] = Object.values(internalByTx).map((pair) => {
    const out = pair.find((m) => m.direction === "out") || pair[0];
    const inn = pair.find((m) => m.direction === "in");
    const toWallet = inn?.walletLabel || findOwnWallet(wallets, out.chain, out.counterparty)?.label || "—";
    return { date: out.date, fromWallet: out.walletLabel || "—", toWallet, amount: out.amount, asset: out.asset, txid: out.txid };
  });

  const seenSwap = new Set<string>();
  const swaps: StatementSwapRow[] = [];
  movements.forEach((m) => {
    const p = swapMap.get(m.key);
    if (!p || seenSwap.has(p.id)) return;
    seenSwap.add(p.id);
    const o = p.out as Movement, i = p.in as Movement;
    const px = safePrice(o, priceLookup);
    swaps.push({
      date: o.date, fromWallet: o.walletLabel || "—", outAmount: o.amount, outAsset: o.asset,
      toWallet: i.walletLabel || "—", inAmount: i.amount, inAsset: i.asset,
      usd: px !== null ? px * o.amount : null, txOut: o.txid, txIn: i.txid,
    });
  });
  swaps.sort((a, b) => (a.date || 0) - (b.date || 0));

  const fees: StatementFeeRow[] = feeMovs.map((m) => {
    const px = safePrice(m, priceLookup);
    return { date: m.date, walletLabel: m.walletLabel || "—", amount: m.amount, asset: m.asset, usd: px !== null ? px * m.amount : null, txid: m.txid };
  });

  const unclassified: StatementUnclassifiedRow[] = unclassifiedMovs.map((m) => {
    const px = safePrice(m, priceLookup);
    return {
      date: m.date, walletLabel: m.walletLabel || "—", direction: m.direction, amount: m.amount, asset: m.asset,
      counterparty: m.counterparty, txid: m.txid, usd: px !== null ? px * m.amount : null,
    };
  });

  return {
    generatedBy,
    generatedAt: Date.now(),
    dateFrom,
    dateTo,
    incompleteWallets,
    flowSummary,
    totalPortfolioValue: total,
    balancePriceLookup: priceLookup,
    walletCount: shownWallets.length,
    holdings: holdings.map((h) => ({ symbol: h.symbol, amount: h.amount, price: h.price, value: h.value })),
    movements: movements.map((m) => ({
      date: m.date, walletLabel: m.walletLabel || "", chain: m.chain, direction: m.direction,
      asset: m.asset, amount: m.amount, counterparty: m.counterparty,
      aliado: isInternalTransfer(m, wallets) ? "Transferencia interna" : swapMap.has(m.key) ? "Cambio de moneda (swap)" : effectiveIsFee(m, classifications) ? "Comisión de red" : nameFor(effectiveAliadoId(m, classifications, aliados) || "sin_clasificar", aliados),
      concepto: effectiveConcepto(m, classifications),
    })),
    aliadoOut: summaryRows.map((r) => ({ name: nameFor(r.id, aliados), assets: Object.entries(r.assets).map(([a, v]) => `${fmtAmt(v)} ${a}`).join(" · "), usdApprox: r.usdApprox })),
    aliadoIn: summaryRowsIn.map((r) => ({ name: nameFor(r.id, aliados), assets: Object.entries(r.assets).map(([a, v]) => `${fmtAmt(v)} ${a}`).join(" · "), usdApprox: r.usdApprox })),
    walletRows,
    walletBlocks,
    fees,
    internals,
    swaps,
    unclassified,
  };
}
