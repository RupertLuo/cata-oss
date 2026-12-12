import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export type WorkbenchView =
  | "conversation"
  | "archived"
  | "automations"
  | "integrations"
  | "providerCredentials"
  | "quickstart"
  | "meeting"
  | "pptPro"
  | "researchRepository"
  | "selectedChannel"
  | "settings"
  | "todos"
  | "library";

export type WorkbenchProductView =
  | "meeting"
  | "researchRepository"
  | "selectedChannel";

export interface WorkbenchViewNavigation {
  activeView: WorkbenchView;
  canBack: boolean;
  canForward: boolean;
  visitedProducts: Record<WorkbenchProductView, boolean>;
  closeProduct(): void;
  goBack(): void;
  goForward(): void;
  openProduct(product: WorkbenchProductView): void;
  openView(view: WorkbenchView): void;
}

interface NavigationEntry {
  view: WorkbenchView;
  threadId: string | null;
}

export function useWorkbenchViewNavigation({
  activeThreadId,
  onSelectThread,
  initialView = "conversation",
}: {
  activeThreadId: string | null;
  initialView?: WorkbenchView;
  onSelectThread(threadId: string): void;
}): WorkbenchViewNavigation {
  const [activeView, setActiveView] = useState<WorkbenchView>(initialView);
  const productReturnView = useRef<WorkbenchView>("conversation");
  const [visitedProducts, setVisitedProducts] = useState<
    Record<WorkbenchProductView, boolean>
  >({
    meeting: false,
    researchRepository: false,
    selectedChannel: initialView === "selectedChannel" || initialView === "library",
  });
  const navStack = useRef<NavigationEntry[]>([]);
  const navCursor = useRef(-1);
  const navReplayTarget = useRef<NavigationEntry | null>(null);
  const [canBack, setCanBack] = useState(false);
  const [canForward, setCanForward] = useState(false);
  const navThreadId = activeView === "conversation" ? activeThreadId : null;

  useEffect(() => {
    const entry = { view: activeView, threadId: navThreadId };
    const target = navReplayTarget.current;
    if (target) {
      if (target.view === entry.view && target.threadId === entry.threadId) {
        navReplayTarget.current = null;
      }
      setCanBack(navCursor.current > 0);
      setCanForward(navCursor.current < navStack.current.length - 1);
      return;
    }
    const top = navStack.current[navCursor.current];
    if (top && top.view === entry.view && top.threadId === entry.threadId) return;
    navStack.current = navStack.current.slice(0, navCursor.current + 1);
    navStack.current.push(entry);
    navCursor.current = navStack.current.length - 1;
    setCanBack(navCursor.current > 0);
    setCanForward(false);
  }, [activeView, navThreadId]);

  const openView = useCallback((view: WorkbenchView) => {
    if (view === "library") setVisitedProducts(current => ({ ...current, selectedChannel: true }));
    setActiveView(view);
  }, []);
  const openProduct = useCallback((product: WorkbenchProductView) => {
    if (activeView !== product) productReturnView.current = activeView;
    setVisitedProducts((current) => current[product]
      ? current
      : { ...current, [product]: true });
    setActiveView(product);
  }, [activeView]);
  const closeProduct = useCallback(() => {
    setActiveView(productReturnView.current);
  }, []);
  const applyNav = useCallback((entry: NavigationEntry) => {
    navReplayTarget.current = entry;
    if (entry.view === "conversation" && entry.threadId) {
      onSelectThread(entry.threadId);
      setActiveView("conversation");
    } else {
      setActiveView(entry.view);
    }
  }, [onSelectThread]);
  const goBack = useCallback(() => {
    if (navCursor.current <= 0) return;
    navCursor.current -= 1;
    applyNav(navStack.current[navCursor.current]);
  }, [applyNav]);
  const goForward = useCallback(() => {
    if (navCursor.current >= navStack.current.length - 1) return;
    navCursor.current += 1;
    applyNav(navStack.current[navCursor.current]);
  }, [applyNav]);

  return {
    activeView,
    canBack,
    canForward,
    visitedProducts,
    closeProduct,
    goBack,
    goForward,
    openProduct,
    openView,
  };
}
