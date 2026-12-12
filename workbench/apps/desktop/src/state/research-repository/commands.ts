import type { EventEnvelope } from "../../local-backend/contracts";
import type { LocalApiClient } from "../../local-backend/local-api-client";
import { createRequestId } from "../../local-backend/request-id";
import type { WorkbenchStore } from "../workbench-store";
import { BrokerReportsController } from "./broker-reports/controller";

type RequestIdFactory = (prefix: string) => string;

export class ResearchRepositoryCommands {
  readonly brokerReports: BrokerReportsController;

  constructor(
    client: LocalApiClient,
    store: WorkbenchStore,
    requestId: RequestIdFactory = createRequestId,
  ) {
    this.brokerReports = new BrokerReportsController(
      client.researchRepository.brokerReports,
      store,
      requestId,
    );
  }

  invalidate(): void {
    this.brokerReports.invalidate();
  }

  hardReset(): void {
    this.brokerReports.hardReset();
  }

  acceptAppliedEvents(events: readonly EventEnvelope[]): void {
    for (const event of events) {
      if (event.kind === "researchRepository.brokerReports.downloadProgress") {
        this.brokerReports.handleDownloadProgress(event.payload);
      }
      if (event.kind === "researchRepository.brokerReports.openProgress") {
        this.brokerReports.handleOpenProgress(event.payload);
      }
    }
  }
}
