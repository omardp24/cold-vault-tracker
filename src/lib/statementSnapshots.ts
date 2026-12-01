import { FIXED_STABLECOINS, SYMBOL_COINGECKO } from "./assets";
import type { HistoryPage, Movement } from "./chains/types";
import { balanceFetchers, historyFetchers } from "./chains";
import { readDb, type Wallet } from "./db";
import { supabase } from "./supabase";
import { addDays, veDayRange, veToday } from "./veDates";
import type { StatementInput } from "./statementPdf";

function validDay(day: string): boolean {
  const date = new Date(day + "T00:00:00Z");
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(date.getTime())
    && date.toISOString().slice(0, 10) === day;
}

async function loadSnapshot(wallet: Wallet, day: string) {
  const { to } = veDayRange(day, day);
  const { data, error } = await supabase.from("wallet_snapshots")
    .select("taken_at, balance_usd").eq("wallet_id", wallet.id)
    .lte("taken_at", to.toISOString())
    .order("taken_at", { ascending: false }).order("id", { ascending: false })
    .limit(1).maybeSingle();
  if (error) throw new Error("No se pudo consultar el historial de saldos.");
  if (!data) return null;
  return { usd: Number(data.balance_usd), at: new Date(data.taken_at).getTime() };
}

/** Revisa el historial sin los filtros del informe antes de arrastrar una lectura anterior. */
async function canCarryBalance(wallet: Wallet, from: number, to: number): Promise<boolean> {
  let cursor: string | null = null;
  const seen = new Set<string>();
  try {
    for (let page = 0; page < 10; page++) {
      const history: HistoryPage = await historyFetchers[wallet.chain](wallet.address, cursor);
      if (history.movements.some((m) => m.verified && m.amount > 0 &&
        (m.date === null || (m.date > from && m.date <= to)))) return false;
      // Para Ethereum el proveedor limita el historial y no entrega cursor.
      if (!history.nextCursor) {
        return wallet.chain !== "ETH" || history.movements.length < 100 ||
          history.movements.some((m) => m.date !== null && m.date <= from);
      }
      // Tron combina dos secuencias, por lo que una fecha vieja en una no prueba que ambas estén cubiertas.
      if (wallet.chain === "BTC" && history.movements.some((m) => m.date !== null && m.date <= from)) return true;
      if (seen.has(history.nextCursor)) return false;
      cursor = history.nextCursor;
      seen.add(cursor);
    }
  } catch {
    return false;
  }
  return false;
}

async function balanceAtCutoff(wallet: Wallet, day: string, prices: Record<string, number | null>) {
  const snapshot = await loadSnapshot(wallet, day);
  if (!snapshot) return null;
  const sourceDay = veToday(snapshot.at);
  const cutoff = veDayRange(day, day).to.getTime();
  if (sourceDay !== day) {
    if (!await canCarryBalance(wallet, snapshot.at, cutoff)) return null;
    return { usd: snapshot.usd, date: sourceDay, adjusted: false };
  }

  const history = await readHistory(wallet, snapshot.at);
  if (!history) return null;
  let delta = 0;
  let adjusted = false;
  for (const movement of history) {
    if (!movement.verified || movement.amount <= 0 || movement.date === null ||
        movement.date <= snapshot.at || movement.date > cutoff) continue;
    // Usar el activo verificado y con precio, sin incluir tokens basura.
    const price = prices[movement.asset] ?? (FIXED_STABLECOINS.has(movement.asset) ? 1 : null);
    if (price === null) {
      if (movement.asset in SYMBOL_COINGECKO) return null;
      continue;
    }
    if (!Number.isFinite(price)) return null;
    delta += (movement.direction === "in" ? 1 : -1) * movement.amount * price;
    adjusted = true;
  }
  const usd = snapshot.usd + delta;
  return Number.isFinite(usd) && usd >= 0 ? { usd, date: sourceDay, adjusted } : null;
}

/** Historial completo disponible o paginado hasta antes de la apertura. */
async function readHistory(wallet: Wallet, earliestCut: number): Promise<Movement[] | null> {
  const movements = new Map<string, Movement>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 10; page++) {
      const history: HistoryPage = await historyFetchers[wallet.chain](wallet.address, cursor);
      for (const movement of history.movements) movements.set(movement.key, movement);
      const reachedCut = history.movements.some((m) => m.date !== null && m.date <= earliestCut);
      if (!history.nextCursor) {
        if (wallet.chain === "ETH" && history.movements.length >= 100 && !reachedCut) return null;
        return [...movements.values()];
      }
      if (wallet.chain === "BTC" && reachedCut) return [...movements.values()];
      if (cursors.has(history.nextCursor)) return null;
      cursor = history.nextCursor;
      cursors.add(cursor);
    }
  } catch {
    return null;
  }
  return null;
}

async function estimateBalances(
  wallet: Wallet, movements: Movement[], cuts: (number | undefined)[], prices: Record<string, number | null>,
): Promise<(number | null)[]> {
  try {
    const balance = await balanceFetchers[wallet.chain](wallet.address);
    const assets = [balance.native, ...balance.tokens];
    return cuts.map((cut) => {
      if (cut === undefined) return null;
      const amounts = new Map<string, number>();
      for (const asset of assets) {
        if (asset.symbol in SYMBOL_COINGECKO || prices[asset.symbol] != null) {
          amounts.set(asset.symbol, (amounts.get(asset.symbol) ?? 0) + asset.amount);
        }
      }
      for (const m of movements) {
        if (!m.verified || m.amount <= 0 || (m.date !== null && m.date <= cut)) continue;
        if (!amounts.has(m.asset) && !(m.asset in SYMBOL_COINGECKO) && prices[m.asset] == null) continue;
        const delta = m.direction === "in" ? -m.amount : m.amount;
        amounts.set(m.asset, (amounts.get(m.asset) ?? 0) + delta);
      }
      let usd = 0;
      for (const [asset, amount] of amounts) {
        // Una posición negativa indica que las transferencias no concilian con el saldo actual.
        if (!Number.isFinite(amount) || amount < -0.000001) return null;
        if (amount <= 0.000001) continue;
        const price = prices[asset] ?? (FIXED_STABLECOINS.has(asset) ? 1 : null);
        if (price === null || !Number.isFinite(price)) return null;
        usd += amount * price;
      }
      return usd;
    });
  } catch {
    return cuts.map(() => null);
  }
}

/** Valora los saldos con los registros diarios de Caracas, independientemente de los filtros de movimientos. */
export async function applyStatementSnapshots(input: StatementInput): Promise<StatementInput> {
  if (!input.dateFrom && !input.dateTo) return input;
  const today = veToday();
  const { dateFrom, dateTo } = input;
  if ((dateFrom && (!validDay(dateFrom) || dateFrom > today))
    || (dateTo && (!validDay(dateTo) || (dateFrom && dateFrom > dateTo)))) {
    throw new Error("Rango de fechas inválido.");
  }

  const openingDay = dateFrom ? addDays(dateFrom, -1) : undefined;
  const closingDay = dateTo && dateTo < today ? dateTo : undefined;
  const wallets = new Map((await readDb()).wallets.map((wallet) => [wallet.id, wallet]));
  const prices = input.balancePriceLookup ?? {};
  const rows: StatementInput["walletRows"] = [];
  for (const row of input.walletRows) {
    const wallet = row.walletId ? wallets.get(row.walletId) : undefined;
    const opening = wallet && openingDay ? await balanceAtCutoff(wallet, openingDay, prices) : null;
    const closing = wallet && closingDay ? await balanceAtCutoff(wallet, closingDay, prices) : null;
    let openingEstimate: number | null = null;
    let closingEstimate: number | null = null;
    if (wallet && closingDay && (!closing || (openingDay && !opening))) {
      const closeCut = veDayRange(closingDay, closingDay).to.getTime();
      const openCut = openingDay ? veDayRange(openingDay, openingDay).to.getTime() : undefined;
      const history = await readHistory(wallet, openCut ?? closeCut);
      if (history) {
        const hasActivity = history.some((m) => m.verified && m.amount > 0 &&
          m.date !== null && m.date <= closeCut);
        const activityInReport = input.movements.some((m) => m.walletLabel === row.label);
        // Una lectura anterior también acredita que la wallet ya existía, aunque no tuviera actividad.
        const registered = closing || opening || await loadSnapshot(wallet, closingDay);
        if (!registered && !hasActivity && !activityInReport) continue;
        [openingEstimate, closingEstimate] = await estimateBalances(wallet, history, [
          opening ? undefined : openCut, closing ? undefined : closeCut,
        ], prices);
      }
    }
    rows.push({
      ...row,
      openingUsd: opening?.usd ?? openingEstimate,
      closingUsd: closingDay ? closing?.usd ?? closingEstimate : row.closingUsd,
      openingSourceDay: opening?.date,
      closingSourceDay: closing?.date,
      openingEstimated: opening?.adjusted || openingEstimate !== null,
      closingEstimated: closing?.adjusted || closingEstimate !== null,
    });
  }
  const byWallet = new Map(rows.map((row) => [row.walletId, row]));
  const historicalTotal = rows.length && rows.every((row) => row.closingUsd !== null)
    ? rows.reduce((sum, row) => sum + (row.closingUsd ?? 0), 0) : null;

  return {
    ...input,
    snapshotDays: { opening: openingDay, closing: closingDay },
    walletRows: rows,
    walletCount: rows.length,
    walletBlocks: input.walletBlocks.filter((block) => byWallet.has(block.walletId)).map((block) => {
      const row = block.walletId ? byWallet.get(block.walletId) : undefined;
      return { ...block, openingEstimated: row?.openingEstimated, closingEstimated: row?.closingEstimated, openingUsd: row?.openingUsd ?? null,
        closingUsd: closingDay ? row?.closingUsd ?? null : block.closingUsd };
    }),
    ...(closingDay ? {
      totalPortfolioValue: historicalTotal,
      holdings: [],
      incompleteWallets: rows.filter((row) => row.closingUsd === null).map((row) => row.label),
    } : {}),
  };
}
