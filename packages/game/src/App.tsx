import { StudioPortalProvider } from "../../../studio/src/components/ui/PortalContainer";
import { mountOpenDesignLoading } from "../../design-system/loading";
import { isBasePath, type MountContext, type MountHandle } from "@opendesignai/contracts";
import { connectShell, withInvokeOptions } from "@opendesignai/shell-sdk";
import { ShellProvider } from "@opendesignai/shell-sdk/react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Link, useLocation } from "react-router";
import { RouterProvider } from "react-router/dom";
import { bindGameHost } from "./host/binding";
import type { GameFeedback } from "./GameWorkspace";
import { GameHostProvider } from "./host/context";
import type { BoundGameHost } from "./host/types";
import { createGameAccount } from "./host/account/session";
import { createGameStorage, gameStorageConfig } from "./host/storage";
import { hasWorkspaceIntent, restoreDraft } from "./host/account/draft";
import { createGameTracking } from "./host/tracking";
import { activeGameProject } from "./host/chrome/projects";
import { createRuntimeConfig } from "./host/api/config";
import { createGameApi } from "./host/api";
import { createGameRoute, knownPage, relativeGamePath } from "./host/router/routes";
import { gameI18n, isLocale, translate, useI18n } from "./host/i18n";
import "./mount.css";

function MissingPage() {
  const { t } = useI18n();
  return <main><h1>{t("Page not found")}</h1><Link to="/">{t("Game Studio")}</Link></main>;
}

let mounting = false;
export async function mount(el: HTMLElement, ctx: MountContext): Promise<MountHandle> {
  const { basePath } = ctx;
  if (typeof basePath !== "string" || !isBasePath(basePath)) throw new Error("Invalid Game base path");
  if (mounting) throw new Error("Game host is already mounted");
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const doc = el.ownerDocument;
  const root = doc.createElement("section");
  const viewport = doc.createElement("div");
  const loading = doc.createElement("div");
  let stopLoading: (() => void) | undefined;
  const portalRoot = doc.createElement("div");
  let renderer: ReturnType<typeof createRoot> | undefined;
  let router: ReturnType<typeof createBrowserRouter> | undefined;
  let disposing: Promise<void> | undefined;
  let host: BoundGameHost | undefined;
  let project: ReturnType<typeof activeGameProject> | undefined;
  let workspace: typeof import("./GameWorkspace") | undefined;
  const cleanups: Array<() => void> = [];

  async function dispose() {
    const failures: unknown[] = [];
    const attempt = (run: () => void) => {
      try { run(); } catch (error) { failures.push(error); }
    };
    if (host) {
      try { await workspace?.flushWorkspace(host); } catch (error) { failures.push(error); }
    }
    attempt(() => renderer?.unmount());
    try { await project?.dispose(); } catch (error) { failures.push(error); }
    attempt(() => router?.dispose());
    attempt(() => workspace?.clearWorkspace());
    if (host) {
      const { storage, tracking } = host;
      const results = await Promise.allSettled([
        Promise.resolve().then(() => storage.flush({ retryFailed: true })), Promise.resolve().then(() => tracking.flush()),
      ]);
      for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    }
    attempt(() => lifetime.abort());
    for (const cleanup of cleanups.reverse()) attempt(cleanup);
    attempt(() => root.remove());
    mounting = false;
    if (failures.length) throw new AggregateError(failures, "Game cleanup failed");
  }
  const unmount = () => disposing ??= dispose();
  mounting = true;
  try {
    root.dataset.motionUi = "";
    root.dataset.motionStudio = "";
    root.dataset.gameRoot = "";
    viewport.dataset.gameViewport = "";
    portalRoot.dataset.gamePortals = "";
    root.append(viewport, portalRoot);
    el.append(root);
    // Native fullscreen hides siblings of the active viewport, including
    // portals. Move the same host to preserve React portal state.
    const placePortals = () => {
      const target = doc.fullscreenElement;
      const parent = target?.matches(".om-gf-viewport, [data-game-feed-stage]") && viewport.contains(target)
        ? target : root;
      if (portalRoot.parentNode !== parent) parent.append(portalRoot);
    };
    doc.addEventListener("fullscreenchange", placePortals);
    cleanups.push(() => doc.removeEventListener("fullscreenchange", placePortals));
    const reflectTheme = () => {
      const theme = el.closest("[data-theme]")?.getAttribute("data-theme");
      root.dataset.theme = theme === "light" || theme === "paper" ? "paper" : "dark";
    };
    reflectTheme();
    const observer = new MutationObserver(reflectTheme);
    for (let target: Element | null = el; target; target = target.parentElement) {
      observer.observe(target, { attributes: true, attributeFilter: ["data-theme"] });
    }
    cleanups.push(() => observer.disconnect());
    // The shell drops its import notice before the session and route chunk are ready.
    loading.setAttribute("role", "status");
    loading.setAttribute("aria-label", translate(isLocale(ctx.locale) ? ctx.locale : "en", "Loading…"));
    viewport.append(loading);
    stopLoading = mountOpenDesignLoading(loading);
    const sdk = await connectShell(ctx.bridge);
    const { session, billing, chrome } = sdk;
    // An optional frame update or catalog read must not stall navigation or generation.
    const { projects, models } = withInvokeOptions(sdk, { signal, timeoutMs: 3000 });
    const feedback: GameFeedback = {};
    const account = await createGameAccount({
      session, billing, chrome, basePath, signal, billingEnabled: sdk.available("billing@1"),
      onUnavailable(kind) {
        if (feedback.unavailable) feedback.unavailable(kind);
        else feedback.pending = kind;
      },
    });
    const storage = await createGameStorage(sdk, account, signal, doc.defaultView ?? undefined);
    const tracking = createGameTracking(ctx, signal, { available: sdk.available("tracking@1") });
    const api = createGameApi({ sdk, signal, account, origin: doc.location.origin, standalone: import.meta.env.MODE === "hosted" });
    const route = createGameRoute({
      root, basePath, chrome, signal,
      async navigate(relative, config) {
        if (!router) throw new Error("Game route unavailable");
        await router.navigate(relative, config);
      },
    });
    host = {
      session, billing, chrome, models, root, portalRoot, basePath,
      projects: sdk.available("projects@1") ? projects : undefined,
      config: createRuntimeConfig(api, account, signal),
      signal, account, storage, tracking, route, api, i18n: gameI18n, dispose: unmount,
      async notifyBuild(chatId, title) {
        if (signal.aborted || !feedback.ready) return false;
        feedback.ready(chatId, title);
        return true;
      },
    };
    project = activeGameProject(host);
    feedback.selectProject = project.select;
    cleanups.push(bindGameHost(host));
    async function loadWorkspace() {
      const module = await import("./GameWorkspace");
      signal.throwIfAborted();
      if (disposing) throw new Error("Game is closing");
      workspace = module;
      return module;
    }
    await restoreDraft().catch(() => account.unavailable("sign-in"));
    signal.throwIfAborted();
    const current = route.current();
    // A validated session draft or community intent needs the full workspace.
    const home = relativeGamePath(current.pathname, basePath) === "/" && !current.search &&
      !hasWorkspaceIntent() && !gameStorageConfig.legacyKeys.some(({ area, key, legacy }) =>
        key === "community.open-target" && storage.read(area, legacy));
    const Surface = home ? (await import("./GameHome")).GameHome : (await loadWorkspace()).GameWorkspace;
    signal.throwIfAborted();
    const missing = <MissingPage />;
    function WorkspaceRoute() {
      const { pathname } = useLocation();
      return knownPage(pathname) ? <Surface load={loadWorkspace} feedback={feedback} /> : missing;
    }
    const element = <WorkspaceRoute />;
    router = createBrowserRouter([
      { index: true, element },
      { path: "explore", caseSensitive: true, element },
      { path: "editor/:id", caseSensitive: true, element },
      { path: "play/:slug", caseSensitive: true, element },
      { path: "*", element: missing },
    ], { basename: basePath, window: doc.defaultView ?? undefined });
    renderer = createRoot(viewport);
    const view = (
      <ShellProvider context={ctx} sdk={sdk}>
        <GameHostProvider value={host}>
          <gameI18n.I18nProvider initialLocale={isLocale(ctx.locale) ? ctx.locale : undefined}>
            <StudioPortalProvider value={portalRoot}>
              <RouterProvider router={router} />
            </StudioPortalProvider>
          </gameI18n.I18nProvider>
        </GameHostProvider>
      </ShellProvider>
    );
    flushSync(() => renderer?.render(view));
  } catch (error) {
    try { await unmount(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Game mount and cleanup failed");
    }
    throw error;
  } finally {
    stopLoading?.();
    loading.remove();
  }
  return { unmount };
}
