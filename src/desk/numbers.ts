import { MatchError } from '../bundle/wire.js';
import { fixtureFor, parseLeague, roster } from '../competition/register.js';
import type { MatchView } from '../competition/play.js';
import { resolveJersey, type JerseyChange } from '../competition/numbers.js';
import type { LedgerReport } from './ledger.js';

interface NumberRef {
  kind: 'goal' | 'card' | 'substitute';
  side?: 'home' | 'away';
  numbers: { label: string; jersey: number }[];
}

function refsOf(match: MatchView, event: MatchView['events'][number]): NumberRef | null {
  const action = event.action;
  if (action.kind === 'goal') {
    return { kind:'goal',side:action.side,numbers:[{label:'actor',jersey:action.actor}] };
  }
  if (action.kind === 'card') {
    return { kind:'card',side:action.side,numbers:[{label:'actor',jersey:action.actor}] };
  }
  if (action.kind === 'substitute') {
    return { kind:'substitute',side:action.side,numbers:[
      {label:'out',jersey:action.out},{label:'into',jersey:action.into}] };
  }
  return null;
}

/**
 * 技术台号码复核板：把原始登记、批准更正与逐动作的时点解析放在同一份
 * 可复核 JSON 中。原始 sheet 永不被更正覆盖。
 */
export function numberBoard(catalogue: unknown, match: MatchView) {
  const league = parseLeague(catalogue);
  const fixture = fixtureFor(league,match.fixture);
  const changes: JerseyChange[] = match.numberChanges.length > 0
    ? match.numberChanges
    : (league.numberChanges ?? []).filter(change=>change.fixture===match.fixture);

  const register = [fixture.home,fixture.away].map((teamId,index)=>({
    team:teamId,
    teamName:roster(league,teamId).name,
    starterJerseys:fixture.selections[index],
    players:roster(league,teamId).sheet.map(player=>({
      player:player.id,
      name:player.name,
      jersey:player.jersey,
      eligible:player.eligible,
      starter:fixture.selections[index].includes(player.jersey),
    })),
  }));

  const timeline = match.events.map(event=>{
    const refs = refsOf(match,event);
    const resolvedRefs = refs
      ? refs.numbers.map(ref=>{
          const teamId = refs.side === 'home' ? fixture.home : fixture.away;
          const team = roster(league,teamId);
          const resolution = event.resolution && refs.numbers.length===1
            ? event.resolution
            : resolveJersey(team,changes,ref.jersey,{second:event.action.second,sequence:event.action.sequence});
          return { label:ref.label, recordedJersey:ref.jersey,
            player:resolution.playerId, wornJersey:resolution.wornJersey,
            status:resolution.status, reason:resolution.reason ?? null, changeId:resolution.changeId ?? null };
        })
      : [];
    return {
      sequence:event.action.sequence,
      second:event.action.second,
      kind:event.action.kind,
      phase:event.phase,
      score:event.score,
      confirmation:event.confirmation ?? 'confirmed',
      team:event.team ?? null,
      player:event.player ?? null,
      outgoing:event.outgoing ?? null,
      incoming:event.incoming ?? null,
      awarded:event.awarded ?? null,
      refs:resolvedRefs,
    };
  });

  const currentNumbers = [fixture.home,fixture.away].flatMap(teamId=>{
    const team = roster(league,teamId);
    return team.sheet.map(player=>({
      team:teamId,
      player:player.id,
      name:player.name,
      registeredJersey:player.jersey,
      currentJersey: (() => {
        let jersey = player.jersey;
        for (const change of changes.filter(c=>c.team===teamId && c.player===player.id)
          .sort((a,b)=>a.second-b.second)) {
          if (match.lastSecond >= change.second) {
            jersey = change.to;
          }
        }
        return jersey;
      })(),
      changed: changes.some(c=>c.team===teamId && c.player===player.id && match.lastSecond>=c.second),
    }));
  });

  return {
    fixture:match.fixture,
    source:match.fingerprint,
    device:match.device,
    serial:match.serial,
    phase:match.phase,
    lastSecond:match.lastSecond,
    score:match.score,
    corrections:changes.map(change=>({
      id:change.id,team:change.team,player:change.player,
      playerName:roster(league,change.team).sheet.find(p=>p.id===change.player)?.name ?? null,
      from:change.from,to:change.to,second:change.second,
      sequence:change.sequence ?? null,reason:change.reason,source:change.source ?? null,
    })),
    register,
    currentNumbers,
    timeline,
    pending:match.pending.map(item=>({
      sequence:item.sequence,second:item.second,kind:item.kind,reason:item.reason,
      resolution:item.resolution,action:item.action,
    })),
  };
}

export function pendingOverview(report: LedgerReport, matchId?: string) {
  const matches = matchId === undefined
    ? report.matches
    : report.matches.filter(match=>match.fixture===matchId);
  if (matchId !== undefined && matches.length===0) {
    throw new MatchError('not-found',`match ${matchId} does not have a report`);
  }
  return {
    report:report.fingerprint,
    items:matches.flatMap(match=>match.pending.map(item=>({
      fixture:match.fixture,
      source:match.fingerprint,
      sequence:item.sequence,
      second:item.second,
      kind:item.kind,
      reason:item.reason,
      resolution:item.resolution,
      action:item.action,
    }))),
  };
}
