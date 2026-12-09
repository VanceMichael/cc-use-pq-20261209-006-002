import type { Action, DecodedMatch } from '../bundle/match.js';
import { MatchError } from '../bundle/wire.js';
import { roster, type Fixture, type League, type Player, type Team } from './register.js';
import {
  changesForFixture,
  resolveJersey,
  type JerseyChange,
  type NumberResolution,
} from './numbers.js';

type MatchPhase = 'scheduled' | 'first' | 'interval' | 'second' | 'finished';
type Pair<T> = [T,T];

interface Squad {
  team: Team;
  active: Set<number>;
  used: Set<number>;
  cautions: Map<number,number>;
  released: Set<number>;
  substitutions: number;
}

export interface Lineup {
  team: string;
  active: number[];
  used: number[];
  released: number[];
  substitutions: number;
}

export interface EventView {
  action: Action;
  phase: MatchPhase;
  score: Pair<number>;
  team?: string;
  player?: string;
  outgoing?: string;
  incoming?: string;
  awarded?: string;
  /** 号码更正场景下该动作的时点解析；普通比赛不携带。 */
  confirmation?: 'confirmed' | 'pending';
  resolution?: NumberResolution;
}

export interface PendingAction {
  sequence: number;
  second: number;
  kind: Action['kind'];
  action: Action;
  reason: string;
  resolution: NumberResolution;
}

export interface MatchView {
  fixture: string;
  fingerprint: string;
  device: string;
  serial: number;
  phase: MatchPhase;
  lastSecond: number;
  halfScore: Pair<number> | null;
  score: Pair<number>;
  lineups: Pair<Lineup>;
  events: EventView[];
  /** 本场适用的号码更正批准（原始登记仍保留在赛程 sheet 中）。 */
  numberChanges: JerseyChange[];
  /** 使用时点无法证实、保留待确认的动作；这些动作不改变比分、阵容与纪律。 */
  pending: PendingAction[];
}

function squad(team: Team, starters: number[]): Squad {
  return { team,active:new Set(starters),used:new Set(starters),cautions:new Map(),released:new Set(),
    substitutions:0 };
}

function active(squad: Squad, number: number): Player {
  const player = squad.team.sheet.find(p=>p.jersey===number);
  if (!player || !squad.active.has(number)) {
    throw new MatchError('rules',`jersey ${number} is not active for ${squad.team.id}`);
  }
  return player;
}

function switchPlayers(squad: Squad, out: number, into: number, limit: number) {
  const outgoing = active(squad,out);
  const incoming = squad.team.sheet.find(p=>p.jersey===into && p.eligible);
  if (!incoming || squad.used.has(into)) {
    throw new MatchError('rules',`jersey ${into} cannot enter for ${squad.team.id}`);
  }
  if (squad.substitutions >= limit) {
    throw new MatchError('rules',`substitution limit reached for ${squad.team.id}`);
  }
  squad.active.delete(out);
  squad.active.add(into);
  squad.used.add(into);
  squad.substitutions += 1;
  return { team:squad.team.id, outgoing:outgoing.id, incoming:incoming.id };
}

function penalize(squad: Squad, actor: number, penalty: 'yellow' | 'red'): Player {
  const player = active(squad,actor);
  const count = (squad.cautions.get(actor) ?? 0) + 1;
  if (penalty === 'yellow') {
    squad.cautions.set(actor,count);
  }
  if (penalty === 'red' || count === 2) {
    squad.active.delete(actor);
    squad.released.add(actor);
  }
  return player;
}

function lineup(team: Squad): Lineup {
  const order = (items: Set<number>) => [...items].sort((a,b)=>a-b);
  return { team:team.team.id,active:order(team.active),used:order(team.used),
    released:order(team.released),substitutions:team.substitutions };
}

function playPhase(phase: MatchPhase): void {
  if (phase !== 'first' && phase !== 'second') {
    throw new MatchError('rules','action requires an active half');
  }
}

function stampOf(action: Action): { second: number; sequence: number } {
  return { second:action.second, sequence:action.sequence };
}

/**
 * 经典路径：没有号码更正的比赛完全沿用号码即身份的状态机，
 * 保证旧档案、旧报表与既有复核结果逐字节一致。
 */
function playClassic(league: League, fixture: Fixture, packet: DecodedMatch): MatchView {
  const squads: Pair<Squad> = [
    squad(roster(league,fixture.home),fixture.selections[0]),
    squad(roster(league,fixture.away),fixture.selections[1]),
  ];
  let phase: MatchPhase = 'scheduled';
  let halfScore: Pair<number> | null = null;
  const score: Pair<number> = [0,0];
  let lastSecond = 0;
  let resumeAt = 0;
  const events: EventView[] = [];
  for (const action of packet.actions) {
    if (action.sequence !== events.length + 1) {
      throw new MatchError('rules',`sequence must continue at ${events.length + 1}`);
    }
    if (action.second < lastSecond || action.second > fixture.maximum) {
      throw new MatchError('rules',`invalid clock at event ${action.sequence}`);
    }
    let facts: Partial<EventView> = {};
    switch (action.kind) {
      case 'start':
        if (phase !== 'scheduled' || action.second !== 0) {
          throw new MatchError('rules','match must start once at zero');
        }
        phase = 'first';
        break;
      case 'half':
        if (phase !== 'first' || action.second < fixture.half) {
          throw new MatchError('rules','half-time is out of sequence');
        }
        halfScore = [...score];
        phase = 'interval';
        break;
      case 'resume':
        if (phase !== 'interval' || lastSecond !== action.second) {
          throw new MatchError('rules','second half must resume at interval clock');
        }
        resumeAt = action.second;
        phase = 'second';
        break;
      case 'finish':
        if (phase !== 'second' || action.second < resumeAt + fixture.half) {
          throw new MatchError('rules','completion is out of sequence');
        }
        phase = 'finished';
        break;
      case 'goal': {
        playPhase(phase);
        const origin = action.side === 'home' ? 0 : 1;
        const player = active(squads[origin],action.actor);
        const credited = action.own ? 1 - origin : origin;
        score[credited] += 1;
        facts = { team:squads[origin].team.id,player:player.id,awarded:squads[credited].team.id };
        break;
      }
      case 'substitute':
        if (phase !== 'interval') {
          playPhase(phase);
        }
        facts = switchPlayers(squads[action.side === 'home' ? 0 : 1],action.out,action.into,fixture.substitutions);
        break;
      case 'card': {
        playPhase(phase);
        const team = squads[action.side === 'home' ? 0 : 1];
        const player = penalize(team,action.actor,action.card);
        facts = { team:team.team.id,player:player.id };
        break;
      }
      case 'remark':
        if (phase === 'scheduled' || phase === 'finished') {
          throw new MatchError('rules','remark requires an open match');
        }
        break;
    }
    if (phase === 'interval' && action.second !== lastSecond && action.kind !== 'half') {
      throw new MatchError('rules','interval actions must keep the match clock stopped');
    }
    lastSecond = action.second;
    events.push({ action,phase,score:[...score],...facts });
  }
  if (phase === 'scheduled') {
    throw new MatchError('rules','match bundle is missing its start event');
  }
  return { fixture:fixture.id,device:packet.recorder,serial:packet.serial,fingerprint:packet.fingerprint,
    phase,lastSecond,halfScore,score,lineups:[lineup(squads[0]),lineup(squads[1])],events,
    numberChanges:[],pending:[] };
}

/**
 * 更正路径：状态以运动员编号（player id）为身份键，号码只是随批准时间线
 * 变化的标签。同一队员跨越换号、罚下与旧设备记录都不会被当成新队员；
 * 时点无法证实的号码动作进入 pending，绝不计入比分或纪律。
 */
interface IdentitySquad {
  team: Team;
  /** 在场队员 -> 最近一次已证实动作所穿着的号码。 */
  active: Map<string,number>;
  /** 曾登场队员 -> 其首发/入场时的登记号码（身份去重用 player id 键）。 */
  usedJerseys: Map<string,number>;
  /** 球队在已证实事件中出现过的全部号码标签（含换号后的新号）。 */
  usedNumbers: Set<number>;
  cautions: Map<string,number>;
  releasedJerseys: Map<string,number>;
  substitutions: number;
}

function identitySquad(team: Team, starters: number[]): IdentitySquad {
  const active = new Map<string,number>();
  const usedJerseys = new Map<string,number>();
  const usedNumbers = new Set<number>(starters);
  for (const jersey of starters) {
    const player = team.sheet.find(p=>p.jersey===jersey);
    if (!player) {
      throw new MatchError('rules',`starter ${jersey} is unavailable for ${team.id}`);
    }
    active.set(player.id,jersey);
    usedJerseys.set(player.id,jersey);
  }
  return { team,active,usedJerseys,usedNumbers,cautions:new Map(),releasedJerseys:new Map(),substitutions:0 };
}

function requireActive(squad: IdentitySquad, playerId: string, recordedJersey: number): Player {
  if (!squad.active.has(playerId)) {
    throw new MatchError('rules',`jersey ${recordedJersey} is not active for ${squad.team.id}`);
  }
  return squad.team.sheet.find(p=>p.id===playerId)!;
}

function penalizeIdentity(squad: IdentitySquad, playerId: string, recordedJersey: number,
    penalty: 'yellow' | 'red', wornJersey: number): Player {
  const player = requireActive(squad,playerId,recordedJersey);
  const count = (squad.cautions.get(playerId) ?? 0) + 1;
  if (penalty === 'yellow') {
    squad.cautions.set(playerId,count);
  }
  if (penalty === 'red' || count === 2) {
    squad.active.delete(playerId);
    squad.releasedJerseys.set(playerId,wornJersey);
  }
  return player;
}

function switchIdentity(squad: IdentitySquad, outRes: NumberResolution, intoRes: NumberResolution,
    action: Extract<Action,{kind:'substitute'}>, limit: number) {
  const outId = outRes.playerId;
  const intoId = intoRes.playerId;
  if (!outId || !squad.active.has(outId)) {
    throw new MatchError('rules',`jersey ${action.out} is not active for ${squad.team.id}`);
  }
  const outgoing = squad.team.sheet.find(p=>p.id===outId)!;
  const incoming = intoId ? squad.team.sheet.find(p=>p.id===intoId) : undefined;
  if (!incoming || !incoming.eligible || squad.usedJerseys.has(incoming.id)) {
    throw new MatchError('rules',`jersey ${action.into} cannot enter for ${squad.team.id}`);
  }
  if (squad.substitutions >= limit) {
    throw new MatchError('rules',`substitution limit reached for ${squad.team.id}`);
  }
  squad.active.delete(outId);
  const wornInto = intoRes.wornJersey ?? action.into;
  squad.active.set(incoming.id,wornInto);
  squad.usedJerseys.set(incoming.id,wornInto);
  squad.usedNumbers.add(wornInto);
  squad.substitutions += 1;
  return { team:squad.team.id,outgoing:outgoing.id,incoming:incoming.id };
}

function noteWorn(squad: IdentitySquad, playerId: string, wornJersey: number): void {
  if (squad.active.has(playerId)) {
    squad.active.set(playerId,wornJersey);
  }
  squad.usedNumbers.add(wornJersey);
}

function identityLineup(squad: IdentitySquad): Lineup {
  const active = [...squad.active.values()].sort((a,b)=>a-b);
  const used = [...squad.usedNumbers].sort((a,b)=>a-b);
  const released = [...squad.releasedJerseys.values()].sort((a,b)=>a-b);
  return { team:squad.team.id,active,used,released,substitutions:squad.substitutions };
}

function playCorrected(league: League, fixture: Fixture, packet: DecodedMatch,
    changes: JerseyChange[]): MatchView {
  const squads: Pair<IdentitySquad> = [
    identitySquad(roster(league,fixture.home),fixture.selections[0]),
    identitySquad(roster(league,fixture.away),fixture.selections[1]),
  ];
  const squadFor = (side: 'home' | 'away') => squads[side === 'home' ? 0 : 1];
  let phase: MatchPhase = 'scheduled';
  let halfScore: Pair<number> | null = null;
  const score: Pair<number> = [0,0];
  let lastSecond = 0;
  let resumeAt = 0;
  const events: EventView[] = [];
  const pending: PendingAction[] = [];

  const markPending = (action: Action, resolution: NumberResolution): Partial<EventView> => {
    pending.push({ sequence:action.sequence, second:action.second, kind:action.kind, action,
      reason:resolution.reason ?? 'usage time cannot be verified', resolution });
    return { confirmation:'pending', resolution };
  };

  for (const action of packet.actions) {
    if (action.sequence !== events.length + 1) {
      throw new MatchError('rules',`sequence must continue at ${events.length + 1}`);
    }
    if (action.second < lastSecond || action.second > fixture.maximum) {
      throw new MatchError('rules',`invalid clock at event ${action.sequence}`);
    }
    let facts: Partial<EventView> = {};
    switch (action.kind) {
      case 'start':
        if (phase !== 'scheduled' || action.second !== 0) {
          throw new MatchError('rules','match must start once at zero');
        }
        phase = 'first';
        break;
      case 'half':
        if (phase !== 'first' || action.second < fixture.half) {
          throw new MatchError('rules','half-time is out of sequence');
        }
        halfScore = [...score];
        phase = 'interval';
        break;
      case 'resume':
        if (phase !== 'interval' || lastSecond !== action.second) {
          throw new MatchError('rules','second half must resume at interval clock');
        }
        resumeAt = action.second;
        phase = 'second';
        break;
      case 'finish':
        if (phase !== 'second' || action.second < resumeAt + fixture.half) {
          throw new MatchError('rules','completion is out of sequence');
        }
        phase = 'finished';
        break;
      case 'goal': {
        playPhase(phase);
        const origin = action.side === 'home' ? 0 : 1;
        const squad = squads[origin];
        const resolution = resolveJersey(squad.team,changes,action.actor,stampOf(action));
        if (resolution.status === 'pending' && resolution.changeId) {
          facts = markPending(action,resolution);
          break;
        }
        const playerId = resolution.playerId;
        if (!playerId) {
          throw new MatchError('rules',`jersey ${action.actor} is not active for ${squad.team.id}`);
        }
        const player = requireActive(squad,playerId,action.actor);
        const worn = resolution.wornJersey ?? action.actor;
        noteWorn(squad,player.id,worn);
        const credited = action.own ? 1 - origin : origin;
        score[credited] += 1;
        facts = { team:squad.team.id,player:player.id,awarded:squads[credited].team.id,
          confirmation:'confirmed',resolution };
        break;
      }
      case 'substitute': {
        if (phase !== 'interval') {
          playPhase(phase);
        }
        const squad = squadFor(action.side);
        const outRes = resolveJersey(squad.team,changes,action.out,stampOf(action));
        const intoRes = resolveJersey(squad.team,changes,action.into,stampOf(action));
        if ((outRes.status === 'pending' && outRes.changeId) ||
            (intoRes.status === 'pending' && intoRes.changeId)) {
          facts = markPending(action, outRes.status === 'pending' && outRes.changeId ? outRes : intoRes);
          break;
        }
        facts = switchIdentity(squad,outRes,intoRes,action,fixture.substitutions);
        facts.confirmation = 'confirmed';
        // 换人同时携带两个号码解析；把进入号码的解析挂在事件上供复核展示。
        facts.resolution = intoRes;
        break;
      }
      case 'card': {
        playPhase(phase);
        const squad = squadFor(action.side);
        const resolution = resolveJersey(squad.team,changes,action.actor,stampOf(action));
        if (resolution.status === 'pending' && resolution.changeId) {
          facts = markPending(action,resolution);
          break;
        }
        const playerId = resolution.playerId;
        if (!playerId) {
          throw new MatchError('rules',`jersey ${action.actor} is not active for ${squad.team.id}`);
        }
        const worn = resolution.wornJersey ?? action.actor;
        noteWorn(squad,playerId,worn);
        const player = penalizeIdentity(squad,playerId,action.actor,action.card,worn);
        facts = { team:squad.team.id,player:player.id,confirmation:'confirmed',resolution };
        break;
      }
      case 'remark':
        if (phase === 'scheduled' || phase === 'finished') {
          throw new MatchError('rules','remark requires an open match');
        }
        break;
    }
    if (phase === 'interval' && action.second !== lastSecond && action.kind !== 'half') {
      throw new MatchError('rules','interval actions must keep the match clock stopped');
    }
    lastSecond = action.second;
    events.push({ action,phase,score:[...score],...facts });
  }
  if (phase === 'scheduled') {
    throw new MatchError('rules','match bundle is missing its start event');
  }
  return { fixture:fixture.id,device:packet.recorder,serial:packet.serial,fingerprint:packet.fingerprint,
    phase,lastSecond,halfScore,score,
    lineups:[identityLineup(squads[0]),identityLineup(squads[1])],
    events,numberChanges:changes,pending };
}

export function play(league: League, fixture: Fixture, packet: DecodedMatch): MatchView {
  if (fixture.id !== packet.match) {
    throw new MatchError('rules','bundle is for another fixture');
  }
  const changes = changesForFixture(league,fixture.id);
  return changes.length === 0
    ? playClassic(league,fixture,packet)
    : playCorrected(league,fixture,packet,changes);
}
