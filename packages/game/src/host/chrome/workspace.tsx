import { createContext, useContext, type ReactNode } from "react";
import { IconButton } from "open-design-ui/icon-button";
import { useI18n } from "../../../../../studio/src/i18n/I18n";
import { RemixIcon } from "../../../../../studio/src/icons/RemixIcons";
import type { WorkspaceChrome } from "../../../../../studio/src/motion/WorkspaceChromeContext";

type GameChrome = Pick<WorkspaceChrome, "openAccountSettings" | "openSubscriptionSettings">;
const Context = createContext<GameChrome | null>(null);
export const GameChromeProvider = Context.Provider;

export function useOptionalWorkspaceChrome() {
  return useContext(Context);
}

export function WorkspaceBack({ fallback, inline = false, onBack }: {
  fallback: () => void;
  inline?: boolean;
  onBack?: () => void;
}) {
  const { t } = useI18n();
  const back = () => {
    onBack?.();
    fallback();
  };
  const button = (
    <IconButton type="button" className="om-studio-back" size="lg" onClick={back}
      aria-label={t("Back")} title={t("Back")} icon={<RemixIcon name="arrow-left-line" size={16} />} />
  );
  return inline ? button : <div className="om-page-back-row">{button}</div>;
}

// Mounted routes request Game mode. Keep the composer if the workspace briefly
// falls back to Create, without loading the standalone grid or its global CSS.
export function CreationHome({ composer }: { composer: ReactNode }) {
  return composer;
}
