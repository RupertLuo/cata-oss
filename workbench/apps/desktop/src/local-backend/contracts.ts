// Boundary: compatibility barrel for authenticated Cata Local Backend resource contracts.
export type * from "./contracts/account";
export {
  accountAuthorityIdentity,
  decodeAccountSnapshot,
  decodeAccountUsageResource,
} from "./contracts/account";
export type * from "./contracts/artifacts";
export type * from "./contracts/automations";
export type * from "./contracts/conversation";
export type * from "./contracts/integrations";
export type * from "./contracts/runtime";
export type * from "./contracts/settings";
export type * from "./contracts/todos";
export type * from "./contracts/data-health";
export { decodeDataHealthResource } from "./contracts/data-health";
export type * from "./contracts/local-profiles";
export { decodeLocalProfilesSnapshot } from "./contracts/local-profiles";
export type * from "./contracts/workspace";
export { fileRootKey } from "./contracts/workspace";
