import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppLink } from "./deepLink.ts";
import { watchDrawerSwipe } from "./edgeSwipe.ts";
import { FILE_PANEL_DOCK_QUERY, storedFilePanelWidth } from "./filePanelWidth.ts";
import type { Settings, UiMode } from "./settings.ts";
import { storedSidebarWidth } from "./sidebarWidth.ts";
import { useMediaQuery } from "./useMediaQuery.ts";

export type LayoutUiMode = UiMode;

export interface SidebarLayoutParams {
  initialLink: AppLink | null;
  settings?: Settings;
  updateSettings?: (patch: Partial<Settings>) => void;
}

/** Keeps the drawer, sidebar, file-panel, project-drawer, header menu, and UI shell mode state. */
export function useSidebarLayout({ initialLink, settings, updateSettings }: SidebarLayoutParams) {
  const settingsUiMode = settings?.uiMode;
  const [fallbackUiMode, setFallbackUiMode] = useState<LayoutUiMode>(() => {
    const attr = typeof document !== "undefined" ? document.documentElement.dataset["uiMode"] : undefined;
    return attr === "classic" ? "classic" : "dsh";
  });
  const uiMode: LayoutUiMode = settingsUiMode === "classic" || settingsUiMode === "dsh" ? settingsUiMode : fallbackUiMode;

  // In DSH mode, "auto" defaults to Conversation View ("chat") whenever supported (paneLens falls back to
  // "terminal" for plain shells without an agent), while keeping Raw Terminal 1 click away and "classic" 100% unchanged.
  const lensSettings = useMemo<Settings | undefined>(
    () => (settings && uiMode === "dsh" && settings.defaultView === "auto" ? { ...settings, defaultView: "chat" } : settings),
    [settings, uiMode],
  );

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset["uiMode"] = uiMode;
    }
  }, [uiMode]);

  const setUiMode = useCallback((next: LayoutUiMode) => {
    setFallbackUiMode(next);
    if (typeof document !== "undefined") {
      document.documentElement.dataset["uiMode"] = next;
    }
    updateSettings?.({ uiMode: next });
  }, [updateSettings]);

  const toggleUiMode = useCallback((explicit?: LayoutUiMode) => {
    const next: LayoutUiMode = explicit === "dsh" || explicit === "classic" ? explicit : uiMode === "dsh" ? "classic" : "dsh";
    setUiMode(next);
  }, [uiMode, setUiMode]);

  // a phone opened by a link that says so starts with its drawer out (lib/deepLink.ts)
  const [drawerOpen, setDrawerOpen] = useState(() => initialLink?.sidebar === "shown" && window.matchMedia?.("(min-width: 769px)").matches !== true);
  const drawerOpenRef = useRef(drawerOpen); drawerOpenRef.current = drawerOpen;
  // from 769px the drawer is a plain sidebar column and its toggle is hidden, so a drawer a
  // narrow window opened must not come back (with its scrim) the next time the window narrows
  const wideScreen = useMediaQuery("(min-width: 769px)");
  useEffect(() => { if (wideScreen) setDrawerOpen(false); }, [wideScreen]);
  // on a phone the drawer follows a swipe in from the left edge, and a swipe back (lib/edgeSwipe.ts)
  useEffect(() => watchDrawerSwipe(() => drawerOpenRef.current, setDrawerOpen), []);
  // Escape puts the open drawer away and goes no further: in the capture phase, so a terminal that kept the
  // focus never receives it. A dialog, an IME composition or a search field with words in it (the sidebar's
  // filter clears them first) on top keeps its own Escape
  useEffect(() => {
    const onEscape = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || !drawerOpenRef.current || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (event.target instanceof HTMLInputElement && event.target.type === "search" && event.target.value !== "") return;
      event.preventDefault();
      event.stopPropagation();
      setDrawerOpen(false);
    };
    window.addEventListener("keydown", onEscape, true);
    return () => window.removeEventListener("keydown", onEscape, true);
  }, []);
  // a desktop opened by a link that says so starts with the sidebar collapsed, and the address says so while it is
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => initialLink?.sidebar === "hidden");
  // the width the sidebar's edge was dragged to on this device; null is the density's own
  const [sidebarWidth, setSidebarWidth] = useState(storedSidebarWidth);
  const filePanelAvailable = useMediaQuery(FILE_PANEL_DOCK_QUERY);
  const [filePanelWidth, setFilePanelWidth] = useState(storedFilePanelWidth);

  // Project drawer, header More menu, terminal find request, and rail search-expand signal live here
  // so App.tsx stays well below APP_HOOK_CEILING (src/app-hooks.test.ts).
  const [projectDrawerOpen, setProjectDrawerOpen] = useState(false);
  const closeProjectDrawer = useCallback(() => setProjectDrawerOpen(false), []);
  const [more, setMore] = useState<{ anchor: HTMLElement } | null>(null);
  const closeMore = useCallback(() => setMore(null), []);
  const [findRequest, setFindRequest] = useState<{ paneId: string | null; serial: number }>({ paneId: null, serial: 0 });
  const [filterFocusTick, setFilterFocusTick] = useState(0);
  const expandToFilter = useCallback(() => {
    setSidebarCollapsed(false);
    setFilterFocusTick((tick) => tick + 1);
  }, []);

  return {
    uiMode,
    setUiMode,
    toggleUiMode,
    lensSettings,
    drawerOpen,
    setDrawerOpen,
    drawerOpenRef,
    wideScreen,
    sidebarCollapsed,
    setSidebarCollapsed,
    sidebarWidth,
    setSidebarWidth,
    filePanelAvailable,
    filePanelWidth,
    setFilePanelWidth,
    projectDrawerOpen,
    setProjectDrawerOpen,
    closeProjectDrawer,
    more,
    setMore,
    closeMore,
    findRequest,
    setFindRequest,
    filterFocusTick,
    expandToFilter,
  };
}
