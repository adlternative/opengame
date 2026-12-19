import type { SkillCategory } from './skillCategories';
import type { TemplateCollection } from './workspacePageRouting';
import { createContext, useContext, type ReactNode } from 'react';
import type { useWorkspace } from './useWorkspace';
import type { GalleryTemplate } from '../../../shared/catalog';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { ProviderSetupEntry } from '../../../shared/workspace-url';
import type { McpEntry } from './pageTracking';
import type { EntitlementHookId } from '../../../shared/entitlement-hooks';

export type GuestSignInIntent = {
  action: 'use_template' | 'create_project' | 'create_brief' | 'create_game' | 'open_editor';
  templateId?: string;
  instruction?: string;
  idempotencyKey?: string;
  /** The button that started sign-in. Without one, templates report `template_use`, creation `studio_generate`. */
  hookId?: EntitlementHookId;
};

export type WorkspaceSurfaceKey =
  | 'explore'
  | 'agent'
  | 'design'
  | 'motion'
  | 'cinema'
  | 'creative'
  | 'scenarios'
  | 'assets'
  | 'skills'
  | 'brand-kit'
  | 'mcp'
  | 'settings'
  | 'game';

export type WorkspaceChrome = {
  workspace: ReturnType<typeof useWorkspace>;
  switchingDisabled: boolean;
  guestMode?: boolean;
  startGuestSignIn?: (intent: GuestSignInIntent) => void;
  saveState: string;
  openLibrary: (trigger?: HTMLElement, template?: GalleryTemplate, collection?: TemplateCollection, industry?: string) => void;
  /** Opens the MCP connection page; `entry` records which control opened it. */
  openConnections: (entry: McpEntry) => void;
  openModelSettings: () => void;
  openProviderSettings?: (provider?: string, entryFrom?: ProviderSetupEntry) => void;
  openAccountSettings?: () => void;
  openSubscriptionSettings?: () => void;
  openHome: () => void;
  openAssets: () => void;
  /** Opens one asset (and optionally one version) in Assets. */
  openAsset?: (assetId: string, assetVersion: string | null) => void;
  openInSuperAgent?: (payload: SuperAgentHandoffPayload) => void;
  /** Opens one existing Super Agent conversation. */
  openSuperAgentChat?: (chatId: string) => void;
  preloadSurface?: (surface: WorkspaceSurfaceKey) => void;
  assetsOpen: boolean;
  openSkills: (category?: SkillCategory | null, trigger?: HTMLElement) => void;
  skillsOpen: boolean;
  toggleSidebar: () => void;
  sidebarOpen: boolean;
  navigationCollapsed: boolean;
  projectNavigation?: ReactNode;
  settingsOpen?: boolean;
  setSidebarTriggerHost?: (element: HTMLSpanElement | null) => void;
  setSourceUpdateAnchor?: (element: HTMLElement | null) => void;
  registerEditor: (guard: EditorGuard | null) => void;
  beforeViewChange: () => Promise<void>;
};
export type EditorGuard = { waitForSaves: () => Promise<void>; blocked: boolean; saveState: string; message: string };
export const WorkspaceChromeContext = createContext<WorkspaceChrome | null>(null);
export const useOptionalWorkspaceChrome = () => useContext(WorkspaceChromeContext);
export function useWorkspaceChrome() {
  const value = useContext(WorkspaceChromeContext);
  if (!value) throw new Error('Workspace controls require WorkspaceFrame');
  return value;
}
