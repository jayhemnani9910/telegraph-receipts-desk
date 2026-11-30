// Moves test USDC from the wallet into escrow on the Telegraph Diamond. Calls are paid from that balance.
// Usage: npm run deposit [-- 5] [-- 5 0xOtherWallet]   (USDC, default 5; a second argument funds another wallet's escrow)
import { createPublicClient, createWalletClient, erc20Abi, formatUnits, http, parseAbi, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import { config, privateKey } from "../src/config.ts";
import { escrowBalance } from "../src/telegraph.ts";

const amount = parseUnits(process.argv[2] ?? "5", 6);
const beneficiary = process.argv[3] as `0x${string}` | undefined;
const account = privateKeyToAccount(privateKey());
const transport = http(config.rpcUrl);
const chain = { ...sepolia, id: config.chainId };
const client = createPublicClient({ chain, transport });
const wallet = createWalletClient({ account, chain, transport });
const ledger = parseAbi(["function depositUSDC(uint256 amount)", "function depositUSDCFor(address beneficiary, uint256 amount)"]);

const usdc = await client.readContract({ address: config.usdc, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
if (usdc < amount) {
  console.error(`The wallet holds ${formatUnits(usdc, 6)} test USDC. Run npm run mint first.`);
  process.exit(1);
}

const send = async (hash: `0x${string}`) => {
  await client.waitForTransactionReceipt({ hash });
  return hash;
};
await send(await wallet.writeContract({ address: config.usdc, abi: erc20Abi, functionName: "approve", args: [config.diamond, amount] }));
const hash = await send(
  beneficiary
    ? await wallet.writeContract({ address: config.diamond, abi: ledger, functionName: "depositUSDCFor", args: [beneficiary, amount] })
    : await wallet.writeContract({ address: config.diamond, abi: ledger, functionName: "depositUSDC", args: [amount] }),
);
const to = beneficiary ?? account.address;
console.log(`Deposited ${formatUnits(amount, 6)} USDC into escrow for ${to}: ${config.explorerTxUrl}${hash}`);
console.log(`Escrow available: ${formatUnits(await escrowBalance(to), 6)} USDC (the node may take a minute to see the deposit)`);
