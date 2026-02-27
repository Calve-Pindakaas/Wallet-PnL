export interface ChainConfig {
  chainId: number;
  name: string;
  nativeCurrency: string;
  /** Pseudo-address used for native ETH in delta tracking */
  nativeAddress: string;
  wethAddress: string;
  stablecoins: StablecoinDef[];
}

export interface StablecoinDef {
  address: string;
  symbol: string;
  decimals: number;
}
