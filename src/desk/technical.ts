import { MatchError, int } from '../bundle/wire.js';
import type { LedgerReport } from './ledger.js';
import type { EventView, MatchView } from '../competition/play.js';
import { fixtureFor, parseLeague, roster, type Team } from '../competition/register.js';
import { resolveJersey, type JerseyChange } from '../competition/numbers.js';

interface PlayerStat {
  player: string;
  team: string;
  minutesOnSeconds: number;
  goals: number;
  ownGoals: number;
  yellow: number;
  red: number;
  starts: boolean;
  /** 该队员在已证实事件中使用过的号码（含批准换号前后的号码）。 */
  jerseys: number[];
  /** 按批准时间线在统计截止时点应穿的号码；无更正时等于登记号码。 */
  currentJersey: number;
}

interface TeamView {
  team: Team;
  playerStats: Map<string,PlayerStat>;
  active: Map<string,number>;
  cautioned: Set<string>;
  jerseys: Map<string,Set<number>>;
}

function enter(side: TeamView, player: string, second: number, starts: boolean, jersey: number): void {
  side.active.set(player,second);
  side.playerStats.set(player,{ player,team:side.team.id,minutesOnSeconds:0,goals:0,ownGoals:0,
    yellow:0,red:0,starts,jerseys:[jersey],currentJersey:jersey });
  side.jerseys.set(player,new Set([jersey]));
}

function leave(side: TeamView, player: string, second: number): void {
  const since = side.active.get(player);
  const stat = side.playerStats.get(player);
  if (since === undefined || !stat) {
    throw new Error('admitted action refers to an inactive player');
  }
  stat.minutesOnSeconds += second-since;
  side.active.delete(player);
}

function noteJersey(side: TeamView, player: string | undefined, jersey: number | null | undefined): void {
  if (!player || jersey === null || jersey === undefined) {
    return;
  }
  const set = side.jerseys.get(player);
  if (set) {
    set.add(jersey);
  }
  const stat = side.playerStats.get(player);
  if (stat) {
    stat.jerseys = [...(side.jerseys.get(player) ?? new Set<number>([jersey]))].sort((a,b)=>a-b);
  }
}

function record(side: TeamView, view: EventView): void {
  const {action} = view;
  const second = action.second;
  if (action.kind === 'substitute') {
    leave(side,view.outgoing!,second);
    enter(side,view.incoming!,second,false,action.into);
  } else if (action.kind === 'goal') {
    const stat = side.playerStats.get(view.player!)!;
    if (action.own) {
      stat.ownGoals += 1;
    } else {
      stat.goals += 1;
    }
  } else if (action.kind === 'card') {
    const stat = side.playerStats.get(view.player!)!;
    if (action.card === 'yellow') {
      stat.yellow += 1;
    }
    if (action.card === 'red' || side.cautioned.has(view.player!)) {
      stat.red += 1;
      leave(side,view.player!,second);
    } else {
      side.cautioned.add(view.player!);
    }
  }
}

function currentNumber(team: Team, changes: readonly JerseyChange[], playerId: string, second: number): number {
  let jersey = team.sheet.find(p=>p.id===playerId)?.jersey ?? 0;
  for (const change of changes
    .filter(c=>c.team===team.id && c.player===playerId)
    .sort((a,b)=>a.second-b.second || a.id.localeCompare(b.id))) {
    if (second >= change.second) {
      jersey = change.to;
    }
  }
  return jersey;
}

export function technical(catalogue: unknown, match: MatchView) {
  const league = parseLeague(catalogue);
  const fixture = fixtureFor(league,match.fixture);
  const changes = match.numberChanges ?? [];
  const views = new Map<string,TeamView>();
  [fixture.home,fixture.away].forEach((id,index)=>{
    const team = roster(league,id);
    const view: TeamView = {team,playerStats:new Map(),active:new Map(),cautioned:new Set(),jerseys:new Map()};
    for (const jersey of fixture.selections[index]) {
      const player = team.sheet.find(p=>p.jersey===jersey)!;
      enter(view,player.id,0,true,jersey);
    }
    views.set(id,view);
  });
  for (const event of match.events) {
    // 待确认动作没有可证实的运动员归属，不进入个人在场时间与统计。
    if (event.confirmation === 'pending' || !event.team) {
      continue;
    }
    const side = views.get(event.team)!;
    const { action } = event;
    const at = { second:action.second, sequence:action.sequence };
    // 先累计技术统计（换人会建立新队员统计），再收集“当时实际使用的号码”。
    record(side,event);
    if (action.kind === 'goal' || action.kind === 'card') {
      const resolved = event.resolution ?? resolveJersey(side.team,changes,action.actor,at);
      noteJersey(side,event.player,resolved.wornJersey ?? action.actor);
    } else if (action.kind === 'substitute') {
      const outRes = resolveJersey(side.team,changes,action.out,at);
      const intoRes = event.resolution ?? resolveJersey(side.team,changes,action.into,at);
      noteJersey(side,event.outgoing,outRes.wornJersey ?? action.out);
      noteJersey(side,event.incoming,intoRes.wornJersey ?? action.into);
    }
  }
  for (const view of views.values()) {
    for (const player of [...view.active.keys()]) {
      leave(view,player,match.lastSecond);
    }
    for (const stat of view.playerStats.values()) {
      stat.currentJersey = currentNumber(view.team,changes,stat.player,match.lastSecond);
      stat.jerseys = [...(view.jerseys.get(stat.player) ?? new Set<number>([stat.currentJersey]))]
        .sort((a,b)=>a-b);
    }
  }
  return { fixture:fixture.id,fingerprint:match.fingerprint,phase:match.phase,
    pending:match.pending.length,
    players:[...views.values()].flatMap(x=>[...x.playerStats.values()]).sort((a,b)=>
      a.team.localeCompare(b.team)||a.player.localeCompare(b.player)) };
}

export function scoreAt(report: LedgerReport, match: string, value: number) {
  const source = report.matches.find(row=>row.fixture===match);
  if (!source) {
    throw new MatchError('not-found',`match ${match} does not have a report`);
  }
  const second = int(value,'look-up second',0,source.lastSecond);
  const current = source.events.findLast(row=>row.action.second<=second);
  return { fixture:source.fixture,source:source.fingerprint,second,
    phase:current?.phase ?? 'scheduled',score:current?.score ?? [0,0],
    events:source.events.filter(row=>row.action.second===second) };
}
