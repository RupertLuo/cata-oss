import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

const MINUTE_MS = 60_000;
const RelativeTimeClockContext = createContext<number | null>(null);

export function RelativeTimeClockProvider({ children }: { children: ReactNode }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | undefined;
    const delay = MINUTE_MS - (Date.now() % MINUTE_MS);
    const timeoutId = setTimeout(() => {
      setNowMs(Date.now());
      intervalId = setInterval(() => setNowMs(Date.now()), MINUTE_MS);
    }, delay);
    return () => {
      clearTimeout(timeoutId);
      if (intervalId !== undefined) clearInterval(intervalId);
    };
  }, []);

  return (
    <RelativeTimeClockContext.Provider value={nowMs}>
      {children}
    </RelativeTimeClockContext.Provider>
  );
}

export function useRelativeTimeClock(): number {
  const nowMs = useContext(RelativeTimeClockContext);
  if (nowMs === null) {
    throw new Error("useRelativeTimeClock requires RelativeTimeClockProvider");
  }
  return nowMs;
}
