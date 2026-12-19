import type { AccountSummary } from '../../../shared/provider-directory';
import type { SignupGrant } from '../../../shared/signup-grant';

export interface CloudWorkspaceSummary {
  id: string;
  slug: string;
  name: string;
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  externalWorkspaceId?: string | null;
}

export interface CloudAccountSummary extends AccountSummary {
  userId?: string;
  appUserId?: string | null;
  authMode?: 'oidc' | 'dev';
  authMethod?: 'session_cookie' | 'pat' | 'oauth_bearer' | 'oidc_jwt' | 'dev_bypass';
  upgradeHandoffEnabled?: boolean;
  patAuthEnabled?: boolean;
  activeWorkspace?: CloudWorkspaceSummary | null;
  workspaces?: CloudWorkspaceSummary[];
  mediaEntitlement?: 'included' | 'not-included' | 'unknown';
  signupGrant?: SignupGrant | null;
  modelGateway?: {
    provider: string;
    mode: 'opendesign' | 'mock';
    availableModelCount?: number;
  };
}

export interface CloudSummaryApiResponse {
  authenticated?: boolean;
  authMode?: 'oidc' | 'dev';
  authMethod?: CloudAccountSummary['authMethod'];
  upgradeHandoffEnabled?: boolean;
  patAuthEnabled?: boolean;
  consoleUrl?: string;
  user?: {
    id?: string;
    appUserId?: string | null;
    email?: string | null;
    displayName?: string | null;
    name?: string | null;
    avatarUrl?: string | null;
    planTier?: string | null;
  } | null;
  activeWorkspace?: CloudWorkspaceSummary | null;
  workspaces?: CloudWorkspaceSummary[];
  billing?: {
    plan?: string;
    mediaEntitlement?: 'included' | 'not-included' | 'unknown';
    hasBalance?: boolean;
    signupGrant?: unknown;
    balanceUsd?: number | null;
    billingInterval?: 'month' | 'year';
    unavailable?: boolean;
  };
  modelGateway?: {
    provider: string;
    mode: 'opendesign' | 'mock';
    availableModelCount?: number;
  };
  // Legacy AccountSummary fields (accepted for mocked unit tests)
  state?: AccountSummary['state'];
  plan?: string;
  balance?: string | number | null;
  billingInterval?: AccountSummary['billingInterval'];
  quota?: AccountSummary['quota'];
  billingUnavailable?: boolean;
  billingError?: { status: number; code?: string };
  error?: string;
  errorCode?: AccountSummary['errorCode'];
}
