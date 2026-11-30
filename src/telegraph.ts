import { privateKeyToAccount } from "viem/accounts";
import { config, privateKey } from "./config.ts";

export type Receipt = {
  receipt_hash: string;
  rail: string;
  payer: string;
  miner: string;
  intent: string;
  amount_uusdc: string;
  epoch_id: number;
  settlement: string;
  chain: string;
  tx_hash?: string;
  timestamp: number;
};

export type AskResult = {
  status: number;
  body: any;
  receipt: Receipt | null;
  // Only the earlier x402 rail set this, for a call that failed after paying. Escrow calls leave it null: a failed
  // escrow call is not billed.
  payment: { success: boolean; transaction?: string; amount?: string } | null;
  durationMs: number;
};

const getJson = async (path: string) => {
  const res = await fetch(`${config.nodeUrl}${path}`);
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
};

// The node's escrow account for a wallet: deposited, charged, unbilled and available, in uUSDC strings.
export const ledgerAccount = (address: string): Promise<Record<string, any>> => getJson(`/v1/ledger/account/${address.toLowerCase()}`);

// What this wallet can still spend from escrow, in uUSDC.
export const escrowBalance = async (address: string) => BigInt((await ledgerAccount(address)).available ?? 0);

// Free discovery
export const listIntents = () => getJson("/engine/v1/intents");
export const intentMiners = (intent: string) => getJson(`/engine/v1/intents/${intent}/miners`);
export const listMiners = (intent?: string) =>
  getJson(`/api/miners?status=active&limit=5000${intent ? `&intent=${intent}` : ""}`);

const decodeHeader = (value: string | null) =>
  value ? JSON.parse(Buffer.from(value, "base64").toString("utf8")) : null;

// Paid client: pays from escrow (the node no longer offers x402 "exact" on Ethereum Sepolia), with a per-call cap
// and a per-run budget. A call that fails is not billed. See https://anjoman.ai/docs/using/escrow-inference
export function createPayer() {
  const account = privateKeyToAccount(privateKey());
  const from = account.address.toLowerCase();
  let spent = 0n;

  const send = (path: string, body: string, payment?: string) =>
    fetch(`${config.nodeUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(payment && { "X-PAYMENT": payment }) },
      body,
    });

  // Signs the node's escrow template as given, filling in only the wallet, nonce and a validity window under 2 minutes.
  const authorize = async (offer: any) => {
    const template: string = offer.extra.message;
    const value = template.match(/Amount:\s*(\d+)\s*uUSDC/)?.[1];
    if (!value) throw new Error("escrow offer has no amount");
    const amount = BigInt(value);
    if (amount > config.maxPerCallUusdc) throw new Error(`price ${amount} uUSDC is over the per-call cap ${config.maxPerCallUusdc}`);
    if (spent + amount > config.maxPerRunUusdc) throw new Error(`run budget ${config.maxPerRunUusdc} uUSDC would be exceeded`);
    const now = Math.floor(Date.now() / 1000);
    const authorization = { from, to: offer.payTo, value, validAfter: String(now - 5), validBefore: String(now + 100), nonce: crypto.randomUUID() };
    const message = template
      .replace("{from}", authorization.from)
      .replace("{nonce}", authorization.nonce)
      .replace("{validAfter}", authorization.validAfter)
      .replace("{validBefore}", authorization.validBefore);
    const signature = await account.signMessage({ message });
    const payload = { x402Version: 2, scheme: "escrow", network: offer.network, payload: { signature, authorization } };
    return { amount, header: Buffer.from(JSON.stringify(payload)).toString("base64") };
  };

  const post = async (path: string, request: unknown): Promise<AskResult> => {
    const started = Date.now();
    const body = JSON.stringify(request);
    let res = await send(path, body);
    if (res.status === 402) {
      const challenge: any = await res.json();
      const offer = challenge.accepts?.find((a: any) => a.scheme === "escrow" && a.network === config.network);
      if (!offer) throw new Error(`the node offers no escrow payment on ${config.network}`);
      const { amount, header } = await authorize(offer);
      spent += amount;
      res = await send(path, body, header);
      // Refused before delivery (balance, nonce, window): nothing billed.
      if (res.status === 402) spent -= amount;
    }
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }
    return {
      status: res.status,
      body: parsed,
      receipt: decodeHeader(res.headers.get("x-payment-response") ?? res.headers.get("x-telegraph-receipt")),
      payment: null,
      durationMs: Date.now() - started,
    };
  };

  return {
    address: account.address,
    spent: () => spent,
    // Auto-routed: the node classifies the query into an Intent and picks a ranked miner.
    ask: (query: string, context?: object) => post("/engine/v1/ask", context ? { query, context } : { query }),
    // Canonical (V2): name the Intent and its typed params. Checked against the Intent's schema before payment,
    // and the answer comes back in the Intent's own shape whichever miner serves it.
    askIntent: (intent: string, params: Record<string, string>, query?: string) =>
      post("/engine/v1/ask", query ? { intent, params, query } : { intent, params }),
    // Canonical ask to one named miner: no routing, no fallback. An incompatible miner is refused before payment.
    askIntentAt: (minerId: string, intent: string, params: Record<string, string>) =>
      post(`/engine/v1/ask/${minerId}`, { intent, params }),
    // Direct: a specific miner and endpoint from its YAML.
    askMiner: (minerId: string, method: string, endpoint: string, payload: object) =>
      post(`/engine/v1/ask/${minerId}`, { method, endpoint, payload }),
  };
}
