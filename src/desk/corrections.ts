// 兼容入口：号码复核板与多设备对账。
export { numberBoard, pendingOverview } from './numbers.js';
export { reconcilePackets, reconcileOrThrow } from './reconcile.js';
export type { Reconciliation, ReconciledFixture, MergedEvent, DuplicateGoal } from './reconcile.js';
