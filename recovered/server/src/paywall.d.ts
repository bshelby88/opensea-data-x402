export declare const PAY_TO = "0x9B8a27e03CEbA490953cDa8AB1291c0E13bAf72f";
export declare const AMOUNT_USDC = "0.01";
export declare const PRICE = "$0.01";
export declare const NETWORK = "eip155:8453";
export declare const FACILITATOR_URL = "https://raen-facilitator.fly.dev/facilitator";
export declare const SERVICE_NAME = "opensea-collection-data";
export declare const paywall: {
    pricing: import("@opensea/tool-sdk").EnvResolver<import("@opensea/tool-sdk").PricingEntry[]>;
    gate: import("@opensea/tool-sdk").GateMiddleware;
};
