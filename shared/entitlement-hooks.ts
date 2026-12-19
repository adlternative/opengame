export const ENTITLEMENT_HOOK_IDS = [
  'header_signin',
  'other_hook',
  'settings_signin',
  'model_hub_signin',
  'template_use',
  'private_link_gate',
  'assets_empty',
  'studio_generate',
  'cloud_export',
  'session_expired_401',
  'header_pricing',
  'bf_banner',
  'bf_hero',
  'bf_hub',
  'model_hub_bf_pill',
  'settings_subscription',
  'studio_free_gate',
  'model_picker_upgrade',
  'studio_res_gate',
  'failure_card_topup',
  'mcp_oauth',
  'template_prep_ai_media',
  'export_done_upsell',
  'community_signin',
  'game_remix_signin',
  // Not a paywall: attributes sign-ins synced in the background from an existing OpenDesign session.
  'silent_sync',
] as const;

export type EntitlementHookId = (typeof ENTITLEMENT_HOOK_IDS)[number];

const ENTITLEMENT_HOOK_ID_SET: ReadonlySet<string> = new Set(ENTITLEMENT_HOOK_IDS);

export function isEntitlementHookId(value: string): value is EntitlementHookId {
  return ENTITLEMENT_HOOK_ID_SET.has(value);
}
