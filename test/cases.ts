// Real mainnet cases used for fixtures (unit tests) and for the live end-to-end test.
export const SOL = 'So11111111111111111111111111111111111111112';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
/** HKR: pump.fun token, one real PumpSwap pool (~$23k liquidity on 6 Dec 2026), found via CoinGecko trending pools. */
export const HKR = '5DLMQuAJdQp4sWvPoNqNqLx8uEjWcFBaTLxLDRCBpump';
/** STRK (Solana SPL mint, trending on CoinGecko): mint authority FvULaw… still live on-chain. */
export const STRK = 'HsRpHQn6VbyMs5b5j5SV6xQ2VvpvvCCzu19GjytVSCoz';
/** SI (Super Inu): Token-2022 with a 1% transfer fee whose authority can change it. */
export const SI = 'DEW9dSN6QpWyNthphCpMmAbZP1Q4cEKR9xQXAri98WDP';

export interface Case {
  name: string;
  kind: 'check_swap' | 'token_risk';
  inputMint?: string;
  outputMint?: string;
  amount?: string;
  slippageBps?: number;
  mint?: string;
  supplyQuote?: boolean;
  /** Simulate a runtime where Solana RPC is blocked (Cloudflare Workers): exercises the Jupiter token-API fallback. */
  rpcDown?: boolean;
  note: string;
}

export const CASES: Case[] = [
  { name: 'sol_usdc', kind: 'check_swap', inputMint: SOL, outputMint: USDC, amount: '1000000000', slippageBps: 50, note: '1 SOL → USDC, liquid pair' },
  { name: 'sol_hkr_thin', kind: 'check_swap', inputMint: SOL, outputMint: HKR, amount: '50000000000', slippageBps: 100, note: '50 SOL → HKR, thin long-tail pool' },
  { name: 'usdc_strk_mint_authority', kind: 'check_swap', inputMint: USDC, outputMint: STRK, amount: '100000000', slippageBps: 100, note: '100 USDC → STRK, live mint authority' },
  { name: 'sol_si_transfer_fee', kind: 'check_swap', inputMint: SOL, outputMint: SI, amount: '1000000000', slippageBps: 100, note: '1 SOL → SI, Token-2022 transfer fee' },
  { name: 'sol_usdc_supplied_quote', kind: 'check_swap', inputMint: SOL, outputMint: USDC, amount: '5000000000', slippageBps: 50, supplyQuote: true, note: '5 SOL → USDC with the agent\'s own Jupiter quote' },
  { name: 'risk_strk', kind: 'token_risk', mint: STRK, note: 'token_risk(STRK)' },
  { name: 'usdc_strk_rpc_blocked', kind: 'check_swap', inputMint: USDC, outputMint: STRK, amount: '100000000', slippageBps: 100, rpcDown: true, note: '100 USDC → STRK with Solana RPC blocked (hosted runtime)' },
  { name: 'risk_hkr', kind: 'token_risk', mint: HKR, note: 'token_risk(HKR)' },
];
