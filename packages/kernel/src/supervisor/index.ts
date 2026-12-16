/**
 * Supervisor Module
 *
 * Process supervision for OpenClawOS applications.
 */

export {
  AppSupervisor,
  type SupervisorOptions,
  type AppProcessConfig,
  type AppProcess,
  type AppStatus,
  type RestartPolicy,
  type SupervisorEvents,
} from "./supervisor.js";
export { SpawnAuthority, type SpawnTicket } from "./spawn-authority.js";

export {
  detectConfinementSupport,
  planConfinement,
  resolveCodeReadPaths,
  type ConfinementGrants,
  type ConfinementPlan,
  type ConfinementSupport,
  type PermissionModelMode,
} from "./confinement.js";
