// 兼容入口：号码更正契约的规范实现位于 ./numbers.js。
export * from './numbers.js';
export {
  parseNumberChanges as parseNumberCorrections,
  parseNumberChanges as parseJerseyCorrections,
  parseNumberChanges as parseJerseyChangesDocument,
  resolveJersey as resolveJerseyNumber,
  resolveJersey as resolvePlayerAtTime,
  resolveJersey as resolveNumberAt,
  currentJersey as currentJerseyFor,
} from './numbers.js';
export type { JerseyChange as NumberCorrection } from './numbers.js';
export type { JerseyChange as NumberChangeRecord } from './numbers.js';
export type { NumberResolution as JerseyResolutionView } from './numbers.js';
