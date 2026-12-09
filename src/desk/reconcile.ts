import { decodeMatch, type DecodedMatch } from '../bundle/match.js';
import { MatchError } from '../bundle/wire.js';
import { admitDevice, parseLeague, fixtureFor } from '../competition/register.js';
import { play, type EventView, type MatchView } from '../competition/play.js';

export interface SourceProvenance {
  recorder: string;
  serial: number;
  fingerprint: string;
  sequence?: number;
}

export interface MergedEvent {
  fixture: string;
  sequence: number;
  second: number;
  kind: EventView['action']['kind'];
  phase: EventView['phase'];
  score: [number, number];
  confirmation: 'confirmed' | 'pending';
  team?: string;
  player?: string;
  awarded?: string;
  resolutionStatus?: string;
  sources: SourceProvenance[];
  duplicateOf?: string;
}

export interface DuplicateGoal {
  fixture: string;
  second: number;
  player: string | null;
  own: boolean;
  credited: number;
  canonical: SourceProvenance;
  duplicates: SourceProvenance[];
}

export interface ReconciledFixture {
  fixture: string;
  phase: MatchView['phase'];
  /** 去重后、仅含已证实动作的确认比分。 */
  score: [number, number];
  /** 待确认进球按记录方可知的受益边归集，绝不并入确认比分。 */
  pendingScore: [number, number];
  sources: { recorder: string; serial: number; fingerprint: string; events: number }[];
  mergedEvents: MergedEvent[];
  duplicates: DuplicateGoal[];
  pending: MatchView['pending'];
  reports: MatchView[];
}

export interface Reconciliation {
  title: string;
  fixtures: ReconciledFixture[];
  duplicates: number;
  pending: number;
}

type PacketInput = Buffer | DecodedMatch;

function asDecoded(packet: PacketInput): DecodedMatch {
  return Buffer.isBuffer(packet) ? decodeMatch(packet) : packet;
}

function goalKey(view: EventView): string | null {
  const action = view.action;
  if (action.kind !== 'goal' || view.confirmation === 'pending' || !view.player) {
    return null;
  }
  return `${action.second}|${view.awarded ?? ''}|${view.player}|${action.own ? 1 : 0}`;
}

/**
 * 多设备来件复核：同一比赛可由赛程登记的多台设备分别交件（旧设备沿用批准前
 * 号码、新设备按新号码记录）。各来源先经同一套时点身份解析，再按物理事件
 * 合并；同一进球被多台设备重复记录时只计一次积分，时点无法证实的动作进入
 * pending，不把进球、换人或纪律决定放到错误运动员名下。
 */
export function reconcilePackets(catalogue: unknown, packets: PacketInput[]): Reconciliation {
  const league = parseLeague(catalogue);
  const decoded = packets.map(asDecoded);
  const groups = new Map<string, DecodedMatch[]>();
  for (const packet of decoded) {
    const fixture = admitDevice(league, packet);
    const list = groups.get(fixture.id) ?? [];
    list.push(packet);
    groups.set(fixture.id, list);
  }
  const result: ReconciledFixture[] = [];
  let totalDuplicates = 0;
  let totalPending = 0;

  for (const [fixtureId, logs] of [...groups.entries()].sort((a,b)=>a[0].localeCompare(b[0]))) {
    const fixture = fixtureFor(league, fixtureId);
    const reports = logs.map(log => play(league, fixture, log));
    const sources = reports.map(report => ({
      recorder: report.device, serial: report.serial, fingerprint: report.fingerprint,
      events: report.events.length,
    }));

    // 展开为带来源的合并事件；同秒按来源次序与源内序号稳定排序。
    interface Tagged { view: EventView; source: SourceProvenance; order: number }
    const tagged: Tagged[] = [];
    reports.forEach((report, sourceIndex) => {
      report.events.forEach(view => {
        tagged.push({
          view,
          source: { recorder: report.device, serial: report.serial, fingerprint: report.fingerprint },
          order: sourceIndex * 1_000_000 + view.action.sequence,
        });
      });
    });
    tagged.sort((a,b)=> a.view.action.second - b.view.action.second || a.order - b.order);

    // 跨来源同一进球去重（同一指纹内的重复动作是可信日志的一部分，不去重）。
    const canonicalByKey = new Map<string, Tagged>();
    const duplicateMarks = new Map<Tagged, string>();
    const duplicateGoalsByKey = new Map<string, DuplicateGoal>();
    for (const item of tagged) {
      const key = goalKey(item.view);
      if (!key) {
        continue;
      }
      const prior = canonicalByKey.get(key);
      if (prior && prior.source.fingerprint !== item.source.fingerprint) {
        duplicateMarks.set(item, `${prior.source.recorder}:${prior.source.serial}:${prior.source.fingerprint}`);
        const goalAction = item.view.action as Extract<EventView['action'],{kind:'goal'}>;
        const origin = goalAction.side === 'home' ? 0 : 1;
        const credited = goalAction.own ? 1 - origin : origin;
        let record = duplicateGoalsByKey.get(key);
        if (!record) {
          record = { fixture:fixtureId, second:goalAction.second, player:item.view.player ?? null,
            own:goalAction.own, credited, canonical:prior.source, duplicates:[] };
          duplicateGoalsByKey.set(key,record);
        }
        record.duplicates.push(item.source);
      } else if (!prior) {
        canonicalByKey.set(key,item);
      }
    }
    const duplicateGoals = [...duplicateGoalsByKey.values()];

    const mergedEvents: MergedEvent[] = tagged.map(item => {
      const view = item.view;
      const duplicateOf = duplicateMarks.get(item);
      return {
        fixture:fixtureId,
        sequence:view.action.sequence,
        second:view.action.second,
        kind:view.action.kind,
        phase:view.phase,
        score:view.score,
        confirmation:view.confirmation ?? 'confirmed',
        ...(view.team ? { team:view.team } : {}),
        ...(view.player ? { player:view.player } : {}),
        ...(view.awarded ? { awarded:view.awarded } : {}),
        ...(view.resolution ? { resolutionStatus:view.resolution.status } : {}),
        sources:[item.source],
        ...(duplicateOf ? { duplicateOf } : {}),
      };
    });

    // 合并比分只累计未被跨来源去重标记的已证实进球：
    // 同一可信日志内同秒同队员的不同动作（按序号区分）仍然各计一次。
    const score: [number,number] = [0,0];
    const pendingScore: [number,number] = [0,0];
    for (const item of tagged) {
      const view = item.view;
      if (view.action.kind !== 'goal') {
        continue;
      }
      const action = view.action;
      const origin = action.side === 'home' ? 0 : 1;
      const credited = action.own ? 1 - origin : origin;
      if (view.confirmation === 'pending') {
        pendingScore[credited] += 1;
        continue;
      }
      if (duplicateMarks.has(item)) {
        continue;
      }
      score[credited] += 1;
    }

    const pending = reports.flatMap(report=>report.pending);
    totalDuplicates += duplicateGoals.reduce((n,d)=>n+d.duplicates.length,0);
    totalPending += pending.length;
    result.push({
      fixture:fixtureId,
      phase:reports[0]?.phase ?? 'scheduled',
      score,
      pendingScore,
      sources,
      mergedEvents,
      duplicates:duplicateGoals,
      pending,
      reports,
    });
  }

  return { title:league.title, fixtures:result, duplicates:totalDuplicates, pending:totalPending };
}

export function reconcileOrThrow(catalogue: unknown, packets: Buffer[]): Reconciliation {
  if (packets.length === 0) {
    throw new MatchError('invalid','reconcile requires at least one match bundle');
  }
  return reconcilePackets(catalogue,packets);
}
