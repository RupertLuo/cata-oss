import { createContext, useContext } from "react";
import type { GuideTopicId } from "./guide-topics";

export const UserGuideContext = createContext<((topic?: GuideTopicId) => void) | null>(null);
export const useUserGuide = () => useContext(UserGuideContext);
