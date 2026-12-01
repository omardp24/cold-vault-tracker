import type { StatementInput } from "./statementPdf";

export function statementBalanceSummary(input: StatementInput, side: "opening" | "closing") {
  const day = input.snapshotDays?.[side];
  const balances = day ? input.walletRows
    .map((row) => side === "opening" ? row.openingUsd : row.closingUsd)
    .filter((usd): usd is number => Number.isFinite(usd)) : [];
  const count = balances.length;
  const total = input.walletRows.length;
  const carried = input.walletRows.filter((row) => {
    const source = side === "opening" ? row.openingSourceDay : row.closingSourceDay;
    return source && source !== day;
  }).length;
  const estimated = input.walletRows.filter((row) => side === "opening" ? row.openingEstimated : row.closingEstimated).length;
  const coverage = day
    ? `Corte · ${day} · ${count < total ? "Cobertura parcial · " : ""}${count} de ${total} wallets${estimated ? ` · ${estimated} estimadas a precios actuales` : ""}${carried ? ` · ${carried} con lectura anterior` : ""}`
    : "Sin fecha de apertura seleccionada";
  return { usd: count ? balances.reduce((sum, usd) => sum + usd, 0) : null, coverage };
}
