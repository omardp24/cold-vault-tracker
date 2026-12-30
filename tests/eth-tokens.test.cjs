// Ejecutar: node --test tests/eth-tokens.test.cjs
// Usar el TypeScript ya instalado para cargar módulos puros sin Next ni conexiones reales.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

const previousLoader = require.extensions[".ts"];
require.extensions[".ts"] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  module._compile(outputText, filename);
};
const { getEthBalance, getEthHistory } = require("../src/lib/chains/eth.ts");
const { buildStatementData } = require("../src/lib/statementAggregation.ts");
const { assessSuspicion, buildKnownIndex } = require("../src/lib/suspicious.ts");
if (previousLoader) require.extensions[".ts"] = previousLoader;
else delete require.extensions[".ts"];

const walletAddress = "0x" + "a".repeat(40);
const officialAddress = "0xdAC17F958D2ee523a2206206994597C13D831ec7";
const fakeAddress = "0x" + "b".repeat(40);
const genuine = { address: officialAddress, symbol: "USDT", decimals: "18", price: { rate: 1 } };
const fakeTokens = [
  { address: fakeAddress, symbol: "USDT", decimals: "6", price: { rate: 1 } },
  { address: fakeAddress, symbol: "USDT\u200b", decimals: "6" },
  { address: fakeAddress, symbol: "UCDT", decimals: "6" },
  { symbol: "USDT", decimals: "6" },
  { address: fakeAddress, symbol: "ETH", decimals: "18" },
];
const huge = "1000000000000000000000000";
const fetchResponse = (t, data) => t.mock.method(globalThis, "fetch", async () =>
  new Response(JSON.stringify(data), { status: 200 }));

test("solo contratos reconocidos: USDT auténtico y ETH nativo; ni imitaciones ni UCDT", async (t) => {
  fetchResponse(t, {
    ETH: { balance: 0.00258791 },
    tokens: [
      { tokenInfo: genuine, balance: "4387090000" },
      ...fakeTokens.map((tokenInfo) => ({ tokenInfo, balance: huge })),
      { tokenInfo: genuine, balance: "0" },
      { tokenInfo: genuine, balance: "NaN" },
      { tokenInfo: { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", symbol: "USDC" }, balance: "90000" },
    ],
  });
  const balance = await getEthBalance(walletAddress);
  assert.equal(balance.native.amount, 0.00258791);
  assert.deepEqual(balance.tokens.map(({ symbol, amount }) => ({ symbol, amount })), [
    { symbol: "USDT", amount: 4387.09 }, { symbol: "USDC", amount: 0.09 },
  ]);
});

test("historial marca no verificados incluso los contratos sin dirección y conserva USDT oficial", async (t) => {
  fetchResponse(t, {
    operations: [genuine, ...fakeTokens].map((tokenInfo, i) => ({
      tokenInfo, transactionHash: "tx" + i, timestamp: 1760000000,
      from: fakeAddress, to: walletAddress, value: i ? huge : "90000",
    })),
  });
  const { movements } = await getEthHistory(walletAddress);
  assert.equal(movements.length, 6);
  assert.equal(movements[0].verified, true);
  assert.equal(movements[0].asset, "USDT");
  assert.equal(movements[0].amount, 0.09);
  assert(movements.slice(1).every((m) => !m.verified));
});

test("estado de cuenta excluye montos no verificados incluso si fueron clasificados o son de una wallet propia", () => {
  const good = { key: "good", chain: "ETH", txid: "good", date: 1760000000000, direction: "in",
    asset: "USDT", amount: 10, verified: true, counterparty: fakeAddress, otherCount: 0, explorer: "", walletLabel: "ETH CAD" };
  const fake = { ...good, key: "fake", txid: "fake", amount: 1e18, verified: false };
  const internalFake = { ...fake, key: "int", txid: "int", counterparty: walletAddress };
  const data = buildStatementData({
    wallets: [{ id: "w", chain: "ETH", address: walletAddress, label: "ETH CAD" }],
    aliados: [], classifications: { fake: { aliadoId: "aliado", concepto: "clasificado" } },
    movements: [good, fake, internalFake], priceLookup: { USDT: 1 }, holdings: [],
    total: 10, incompleteWallets: [], generatedBy: "Prueba", walletBalances: { w: 10 },
  });
  assert.equal(data.flowSummary.inUsd, 10);
  assert.equal(data.movements.length, 1);
  assert.equal(data.internals.length, 0);
  assert.equal(data.walletRows[0].movCount, 1);
  assert(!JSON.stringify(data).includes("1000000000000000000"));
});

test("una contraparte conocida no puede legitimar un token desconocido", () => {
  const contacts = buildKnownIndex([{ chain: "ETH", address: fakeAddress }]);
  const result = assessSuspicion({ chain: "ETH", direction: "in", counterparty: fakeAddress, usd: null, verified: false }, contacts, contacts);
  assert.equal(result.label, "Token no verificado");
});
