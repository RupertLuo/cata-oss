// Boundary: Workbench Renderer preference; persists only non-sensitive confirmation UI state.

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

import {
  ACTION_CONFIRMATION_STORAGE_KEY,
  readActionConfirmationPreference,
  storeActionConfirmationPreference,
} from "./action-confirmation-preference-storage";

export { ACTION_CONFIRMATION_STORAGE_KEY };

interface ActionConfirmationPreference {
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
}

const ActionConfirmationContext = createContext<ActionConfirmationPreference>({
  enabled: true,
  setEnabled: () => undefined,
});

export function ActionConfirmationProvider({ children }: { children: ReactNode }) {
  const [enabled, setEnabledState] = useState(readActionConfirmationPreference);
  const setEnabled = useCallback((nextEnabled: boolean) => {
    setEnabledState(nextEnabled);
    storeActionConfirmationPreference(nextEnabled);
  }, []);
  const value = useMemo(() => ({ enabled, setEnabled }), [enabled, setEnabled]);

  return (
    <ActionConfirmationContext.Provider value={value}>
      {children}
    </ActionConfirmationContext.Provider>
  );
}

export function useActionConfirmationPreference(): ActionConfirmationPreference {
  return useContext(ActionConfirmationContext);
}
