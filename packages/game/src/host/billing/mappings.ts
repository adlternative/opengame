import type { HostMapping } from "../../../build/resolve-host.ts";

export default [
  { from: "studio/src/motion/campaignAttribution.ts", to: "./campaignAttribution.ts",
    exports: ["YEAR_END_CAMPAIGN", "campaignPlansAttribution", "campaignPricingHref", "campaignPricingUrl",
      "newCampaignEntryId", "pricingLinkTargetProps", "productCampaignSource", "useBlackFridayActive"] },
  { from: "studio/src/motion/entitlementModalBus.ts", to: "./upgrade.ts",
    exports: ["hasEntitlementModalListeners", "openEntitlementModal", "markExternalCheckoutPending", "isCloudWebMode", "useCloudWebMode"] },
  { from: "studio/src/motion/entitlementAttribution.ts", to: "./attribution.ts",
    exports: ["readAccountPlan", "useCheckoutReturnRefresh", "rememberActiveTemplateAttribution"] },
  { from: "studio/src/motion/upgradeRouting.ts", to: "./upgrade.ts", exports: ["openPlansDialogWith", "routeUpgradeClick"] },
  { from: "studio/src/motion/upgradeIntent.ts", to: "./upgrade.ts", exports: ["clearUpgradeIntent"] },
  { from: "studio/src/motion/BalanceEntry.tsx", to: "./balance.ts", exports: ["formatBalance", "quotaShare"] },
  { from: "studio/src/motion/monetization/monetizationGateBus.ts", to: "./gates.ts",
    exports: ["openBalanceGate", "openConcurrencyGate", "handleMonetizationGateError", "detectMonetizationGateFromError"] },
  { from: "studio/src/motion/monetization/FirstExportUpsellBar.tsx", to: "./FirstExportUpsellBar.tsx",
    exports: ["FirstExportUpsellBar"] },
] as const satisfies readonly HostMapping[];
