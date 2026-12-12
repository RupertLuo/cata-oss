import type {
  MeetingDetailResource,
  MeetingSummaryResource,
} from "../../local-backend/meeting";
import type { AppFailure } from "../../local-backend/app-failure";

export interface MeetingOperationError {
  name: string;
  failure: AppFailure;
}

export interface MeetingState {
  archivedList: MeetingSummaryResource[];
  archivedLoading: boolean;
  archivedReadFailure: AppFailure | null;
  list: MeetingSummaryResource[];
  selectedId: string | null;
  selected: MeetingDetailResource | null;
  trash: boolean;
  query: string;
  loading: boolean;
  mutation: string | null;
  operationError: MeetingOperationError | null;
  readFailure: AppFailure | null;
}

export function initialMeetingState(): MeetingState {
  return {
    archivedList: [],
    archivedLoading: false,
    archivedReadFailure: null,
    list: [],
    selectedId: null,
    selected: null,
    trash: false,
    query: "",
    loading: false,
    mutation: null,
    operationError: null,
    readFailure: null,
  };
}
