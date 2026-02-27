import { ChainConfig } from "./types";

export const NATIVE_ADDRESS = "NATIVE";

const CHAINS: Record<number, ChainConfig> = {
  1: {
    chainId: 1,
    name: "Ethereum",
    nativeCurrency: "ETH",
    nativeAddress: NATIVE_ADDRESS,
    wethAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2".toLowerCase(),
    stablecoins: [
      { address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48".toLowerCase(), symbol: "USDC", decimals: 6 },
      { address: "0xdAC17F958D2ee523a2206206994597C13D831ec7".toLowerCase(), symbol: "USDT", decimals: 6 },
      { address: "0x6B175474E89094C44Da98b954EedeAC495271d0F".toLowerCase(), symbol: "DAI", decimals: 18 },
    ],
  },
  8453: {
    chainId: 8453,
    name: "Base",
    nativeCurrency: "ETH",
    nativeAddress: NATIVE_ADDRESS,
    wethAddress: "0x4200000000000000000000000000000000000006".toLowerCase(),
    stablecoins: [
      { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913".toLowerCase(), symbol: "USDC", decimals: 6 },
      { address: "0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb".toLowerCase(), symbol: "DAI", decimals: 18 },
    ],
  },
};

export function getChainConfig(chainId: number): ChainConfig {
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`Unsupported chainId: ${chainId}`);
  return chain;
}

export function isStablecoin(chainId: number, tokenAddress: string): boolean {
  const chain = getChainConfig(chainId);
  return chain.stablecoins.some((s) => s.address === tokenAddress.toLowerCase());
}

export function isWeth(chainId: number, tokenAddress: string): boolean {
  const chain = getChainConfig(chainId);
  return chain.wethAddress === tokenAddress.toLowerCase();
}

export function isQuoteAsset(chainId: number, tokenAddress: string): boolean {
  return isStablecoin(chainId, tokenAddress) || isWeth(chainId, tokenAddress);
}

export function getStablecoinDecimals(chainId: number, tokenAddress: string): number | null {
  const chain = getChainConfig(chainId);
  const sc = chain.stablecoins.find((s) => s.address === tokenAddress.toLowerCase());
  return sc?.decimals ?? null;
}

export function getAllChainIds(): number[] {
  return Object.keys(CHAINS).map(Number);
}
