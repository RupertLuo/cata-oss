export interface EvidenceReviewResource {
  artifactId: string;
  digest: string;
  revision: number;
  reviewed: boolean;
  updatedAt: number | null;
}
export interface EvidenceReviewStatus {
  artifactId: string;
  digest: string;
  review: EvidenceReviewResource;
  hasNewerVersion: boolean;
  hasOtherVersions: boolean;
}
export interface EvidenceReviewWrite {
  requestId: string;
  expectedRevision: number;
  reviewed: boolean;
}
