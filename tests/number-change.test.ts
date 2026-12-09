import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { league, packet } from '../examples/sample.js';
import { audit } from '../src/desk/ledger.js';
import { numberBoard, pendingOverview } from '../src/desk/numbers.js';
import { reconcilePackets } from '../src/desk/reconcile.js';
import { technical } from '../src/desk/technical.js';
import { discipline } from '../src/desk/summary.js';
import { parseLeague, type League } from '../src/competition/register.js';
import { parseNumberChanges, resolveJersey } from '../src/competition/numbers.js';
import { encodeArchive, decodeArchive } from '../src/bundle/archive.js';

type Row = { sequence:number; second:number };
const A = <T extends Record<string,unknown>>(sequence:number, second:number, rest:T) =>
  ({ sequence, second, ...rest }) as Row & T;

const CHANGE = {
  id:'chg-c1', fixture:'creek-bay', team:'creek', player:'creek-1',
  from:1, to:2, second:200, reason:'jersey-damaged',
};

/** 主线场景：creek-1 的 1 号球衣破损，批准在 200 秒改用 2 号；
 *  2 号原登记队员 creek-2 已在 120 秒红牌罚下。旧设备 240 秒仍报 1 号，
 *  新设备 260 秒按 2 号记进球。 */
function mainActions() {
  return [
    A(1,0,{kind:'start'}),
    A(2,40,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,120,{kind:'card',side:'home',actor:2,card:'red'}),
    A(4,200,{kind:'remark',text:'number 1 damaged; creek-1 approved to wear 2'}),
    A(5,240,{kind:'goal',side:'home',actor:1,own:false}),
    A(6,260,{kind:'goal',side:'home',actor:2,own:false}),
    A(7,300,{kind:'half'}),
    A(8,300,{kind:'substitute',side:'home',out:3,into:4}),
    A(9,300,{kind:'resume'}),
    A(10,600,{kind:'finish'}),
  ];
}

function correctedLeague(changes: unknown[] = [structuredClone(CHANGE)]): League {
  const lg = structuredClone(league);
  lg.numberChanges = parseNumberChanges(changes, league);
  return lg;
}

function mainPacket(serial=11, recorder='field-one') {
  return packet({ match:'creek-bay', recorder, serial, actions:mainActions() as never });
}

test('approved number change resolves old and new device records to the same athlete with a time boundary',()=>{
  const lg = correctedLeague();
  const report = audit(lg,[mainPacket()]);
  const match = report.matches[0];
  assert.equal(match.fixture,'creek-bay');
  assert.deepEqual(match.score,[3,0]);
  assert.equal(match.numberChanges.length,1);
  assert.equal(match.pending.length,0);

  const bySeq = new Map(match.events.map(e=>[e.action.sequence,e]));
  // 边界前：2 号仍是原登记队员 creek-2（进球与红牌都不被更正改写）。
  assert.equal(bySeq.get(2)?.player,'creek-2');
  assert.equal(bySeq.get(2)?.resolution?.status,'returned-owner');
  assert.equal(bySeq.get(2)?.resolution?.wornJersey,2);
  assert.equal(bySeq.get(3)?.player,'creek-2');
  assert.equal(bySeq.get(3)?.action.kind,'card');
  // 边界后旧号码记录（批准前录入的旧约定）仍归 creek-1，实际穿着新号 2。
  const stale = bySeq.get(5)!;
  assert.equal(stale.player,'creek-1');
  assert.equal(stale.resolution?.status,'old-number-alias');
  assert.equal(stale.resolution?.recordedJersey,1);
  assert.equal(stale.resolution?.wornJersey,2);
  // 新设备按新号码记进球：归 creek-1，而不是已罚下的 2 号原主 creek-2。
  const fresh = bySeq.get(6)!;
  assert.equal(fresh.player,'creek-1');
  assert.equal(fresh.resolution?.status,'new-number');
  assert.equal(fresh.resolution?.wornJersey,2);
  // 每个动作只让比分增加一次：三个进球 -> [3,0]。
  assert.deepEqual(match.events.filter(e=>e.action.kind==='goal').map(e=>e.score),
    [[1,0],[2,0],[3,0]]);

  // 终场阵容按已证实状态展示：creek-1 以新号 2 在场上，creek-4 接替 creek-3。
  assert.deepEqual(match.lineups[0].active,[2,4]);
  assert.deepEqual(match.lineups[0].released,[2]);
  // 本主线报文没有客队纪律动作，客队无人被罚下。
  assert.deepEqual(match.lineups[1].released,[]);
  // 原始登记未被更正覆盖，仍可复核。
  assert.equal(league.teams[0].sheet.find(p=>p.id==='creek-1')?.jersey,1);
  assert.equal(league.teams[0].sheet.find(p=>p.id==='creek-2')?.jersey,2);

  const stats = technical(lg,match);
  const p1 = stats.players.find(p=>p.player==='creek-1')!;
  assert.equal(p1.goals,2);
  assert.deepEqual(p1.jerseys,[1,2]);
  assert.equal(p1.currentJersey,2);
  assert.equal(p1.minutesOnSeconds,600);
  const p2 = stats.players.find(p=>p.player==='creek-2')!;
  assert.equal(p2.goals,1);
  assert.equal(p2.red,1);
  assert.equal(p2.minutesOnSeconds,120);

  const disc = discipline(report,'a');
  const creek2 = disc.records.find(r=>r.player==='creek-2')!;
  assert.equal(creek2.dismissals[0]?.cause,'red');
  assert.equal(creek2.dismissals[0]?.sequence,3);
  assert.ok(!disc.records.some(r=>r.player==='creek-1' && r.dismissals.length>0));

  const board = numberBoard(lg,match);
  assert.equal(board.register[0]?.players.find(p=>p.player==='creek-1')?.jersey,1);
  const boardSeq6 = board.timeline.find(t=>t.sequence===6)!;
  assert.equal(boardSeq6.refs[0]?.player,'creek-1');
  assert.equal(boardSeq6.refs[0]?.status,'new-number');
});

test('a damage declaration does not rewrite events already proven before the boundary',()=>{
  const lg = correctedLeague();
  // 只送到边界前（红牌在 120 秒）的片段：更正不应改变先前已证实事件。
  const early = mainActions().slice(0,3);
  const report = audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:12,actions:early as never})]);
  const match = report.matches[0];
  assert.equal(match.phase,'first');
  assert.deepEqual(match.score,[1,0]);
  assert.equal(match.events[1]?.player,'creek-2');
  assert.equal(match.events[2]?.player,'creek-2');
  assert.deepEqual(match.lineups[0].released,[2]);
});

test('actions at the reused-number boundary without ordering proof stay pending and change nothing',()=>{
  const lg = correctedLeague();
  const goalAtBoundary = [
    A(1,0,{kind:'start'}),
    A(2,200,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,300,{kind:'half'}),
    A(4,300,{kind:'resume'}),
    A(5,600,{kind:'finish'}),
  ];
  const report = audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:13,actions:goalAtBoundary as never})]);
  const match = report.matches[0];
  assert.equal(match.pending.length,1);
  assert.equal(match.pending[0]?.sequence,2);
  assert.equal(match.pending[0]?.resolution.status,'pending');
  assert.equal(match.pending[0]?.resolution.playerId,null);
  assert.match(match.pending[0]?.reason ?? '',/cannot be ordered/);
  // 待确认进球不计分、不归属；比赛按 0:0 结束 -> 双方各 1 分。
  assert.deepEqual(match.score,[0,0]);
  assert.equal(match.events[1]?.confirmation,'pending');
  assert.deepEqual(match.lineups[0].active,[1,2,3]);
  const overview = pendingOverview(report,'creek-bay');
  assert.equal(overview.items.length,1);
  const group = report.standings.filter(r=>r.group==='a').map(r=>[r.team,r.points]);
  assert.deepEqual(group.find(([t])=>t==='creek')?.[1],1);
  assert.deepEqual(group.find(([t])=>t==='bay')?.[1],1);

  // 边界上的黄牌同样保留待确认：不产生警告、罚下或纪律记录。
  const cardAtBoundary = [
    A(1,0,{kind:'start'}),
    A(2,200,{kind:'card',side:'home',actor:2,card:'yellow'}),
    A(3,300,{kind:'half'}),
    A(4,300,{kind:'resume'}),
    A(5,600,{kind:'finish'}),
  ];
  const cardReport = audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:14,actions:cardAtBoundary as never})]);
  const cardMatch = cardReport.matches[0];
  assert.equal(cardMatch.pending.length,1);
  assert.deepEqual(cardMatch.lineups[0].released,[]);
  assert.equal(discipline(cardReport,'a').records.length,0);

  // 边界上的换人也不得在身份未证实前落地。
  const subAtBoundary = [
    A(1,0,{kind:'start'}),
    A(2,200,{kind:'substitute',side:'home',out:2,into:4}),
    A(3,300,{kind:'half'}),
    A(4,300,{kind:'resume'}),
    A(5,600,{kind:'finish'}),
  ];
  const subReport = audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:15,actions:subAtBoundary as never})]);
  const subMatch = subReport.matches[0];
  assert.equal(subMatch.pending.length,1);
  assert.equal(subMatch.pending[0]?.kind,'substitute');
  assert.equal(subMatch.lineups[0].substitutions,0);
  assert.deepEqual(subMatch.lineups[0].active,[1,2,3]);
});

test('a correction never turns a dismissed player into a new player under the reused number',()=>{
  // creek-2（2 号）120 秒红牌罚下；批准其在 200 秒改用 creek-1 登记的 1 号。
  const lg = structuredClone(league) as typeof league;
  lg.numberChanges = [{ id:'chg-c2',fixture:'creek-bay',team:'creek',player:'creek-2',
    from:2,to:1,second:200,reason:'identity-continuity' }];
  const lateGoal = [
    A(1,0,{kind:'start'}),
    A(2,120,{kind:'card',side:'home',actor:2,card:'red'}),
    A(3,260,{kind:'goal',side:'home',actor:1,own:false}),
    A(4,300,{kind:'half'}),
    A(5,300,{kind:'resume'}),
    A(6,600,{kind:'finish'}),
  ];
  // 260 秒的 1 号按更正解析为已罚下的 creek-2，必须按非活跃运动员拒绝，
  // 而不是当作 1 号原主 creek-1 的进球。
  assert.throws(()=>audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:16,actions:lateGoal as never})]),
    /jersey 1 is not active/);
  const oldNumberAfterDismissal = [
    A(1,0,{kind:'start'}),
    A(2,120,{kind:'card',side:'home',actor:2,card:'red'}),
    A(3,260,{kind:'goal',side:'home',actor:2,own:false}),
    A(4,300,{kind:'half'}), A(5,300,{kind:'resume'}), A(6,600,{kind:'finish'}),
  ];
  assert.throws(()=>audit(lg,[packet({match:'creek-bay',recorder:'field-one',serial:17,actions:oldNumberAfterDismissal as never})]),
    /jersey 2 is not active/);
});

test('sequence anchors order same-second boundary usage deterministically',()=>{
  const team = league.teams[0]!;
  const changes = parseNumberChanges([{ ...CHANGE, second:300, sequence:5 }], league);
  assert.equal(resolveJersey(team,changes,2,{second:300,sequence:4}).playerId,'creek-2');
  assert.equal(resolveJersey(team,changes,2,{second:300,sequence:5}).playerId,'creek-2');
  assert.equal(resolveJersey(team,changes,2,{second:300,sequence:6}).playerId,'creek-1');
  assert.equal(resolveJersey(team,changes,2,{second:300}).status,'pending');
  // 旧号码 1 身份唯一，同秒也不会产生两个人选。
  assert.equal(resolveJersey(team,changes,1,{second:300,sequence:4}).playerId,'creek-1');
});

test('two registered devices reporting the same goal under old and new numbers count it once',()=>{
  const lg = structuredClone(league) as typeof league;
  lg.fixtures[0]!.recorders = ['field-one','field-two'];
  lg.numberChanges = [structuredClone(CHANGE)];
  const devA = [
    A(1,0,{kind:'start'}),
    A(2,260,{kind:'goal',side:'home',actor:1,own:false}),
    A(3,300,{kind:'half'}), A(4,300,{kind:'resume'}), A(5,600,{kind:'finish'}),
  ];
  const devB = [
    A(1,0,{kind:'start'}),
    A(2,260,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,300,{kind:'half'}), A(4,300,{kind:'resume'}), A(5,600,{kind:'finish'}),
  ];
  const bytesA = packet({match:'creek-bay',recorder:'field-one',serial:21,actions:devA as never});
  const bytesB = packet({match:'creek-bay',recorder:'field-two',serial:31,actions:devB as never});
  const recon = reconcilePackets(lg,[bytesA,bytesB]);
  const fx = recon.fixtures[0]!;
  assert.deepEqual(fx.score,[1,0]);
  assert.equal(recon.duplicates,1);
  assert.equal(fx.duplicates.length,1);
  assert.equal(fx.duplicates[0]?.player,'creek-1');
  assert.equal(fx.sources.length,2);
  // 每台设备单独复核都把该球归到 creek-1。
  assert.equal(audit(lg,[bytesA]).matches[0]!.score[0],1);
  assert.equal(audit(lg,[bytesB]).matches[0]!.score[0],1);
  // 既有严格档案规则不变：同一比赛两份不同日志仍需人工处理。
  assert.throws(()=>audit(lg,[bytesA,bytesB]),/multiple distinct match logs/);
  // 未登记设备不能交件。
  const rogue = packet({match:'creek-bay',recorder:'field-three',serial:1,actions:devA as never});
  assert.throws(()=>reconcilePackets(lg,[rogue]),/cannot deliver/);
});

test('reconcile keeps distinct same-second goals inside one log while collapsing only cross-device copies',()=>{
  const lg = structuredClone(league) as typeof league;
  lg.fixtures[0]!.recorders = ['field-one','field-two'];
  lg.numberChanges = [structuredClone(CHANGE)];
  // 同一可信日志内，creek-1 在 260 秒按序号连续打进两球（旧号约定两条记录）。
  const sourceA = [
    A(1,0,{kind:'start'}),
    A(2,260,{kind:'goal',side:'home',actor:1,own:false}),
    A(3,260,{kind:'goal',side:'home',actor:1,own:false}),
    A(4,300,{kind:'half'}), A(5,300,{kind:'resume'}), A(6,600,{kind:'finish'}),
  ];
  // 另一台设备只重复记录其中同一物理进球（新号码）。
  const sourceB = [
    A(1,0,{kind:'start'}),
    A(2,260,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,300,{kind:'half'}), A(4,300,{kind:'resume'}), A(5,600,{kind:'finish'}),
  ];
  const bytesA = packet({match:'creek-bay',recorder:'field-one',serial:41,actions:sourceA as never});
  const bytesB = packet({match:'creek-bay',recorder:'field-two',serial:42,actions:sourceB as never});
  const recon = reconcilePackets(lg,[bytesA,bytesB]);
  const fx = recon.fixtures[0]!;
  assert.deepEqual(fx.score,[2,0]);
  assert.equal(recon.duplicates,1);
  assert.equal(fx.duplicates.length,1);
});

test('matches without corrections keep the classic archive path and report shape',()=>{
  const report = audit(league,[packet()]);
  const match = report.matches[0]!;
  assert.deepEqual(match.score,[2,1]);
  assert.deepEqual(match.numberChanges,[]);
  assert.deepEqual(match.pending,[]);
  assert.ok(match.events.every(e=>e.confirmation===undefined));
  const saved = JSON.parse(JSON.stringify(report));
  assert.equal(saved.matches[0].events[1].player,'creek-1');
});

test('corrections survive archive framing and recompute identically through check',()=>{
  const lg = correctedLeague();
  const bytes = mainPacket();
  const archive = encodeArchive(lg,[bytes]);
  const decoded = decodeArchive(archive);
  const parsed = parseLeague(decoded.catalogue);
  assert.equal(parsed.numberChanges?.[0]?.to,2);
  const replayed = audit(parsed,decoded.packets);
  assert.deepEqual(replayed.matches[0]!.score,[3,0]);
  // 报表可复算：checkReport 风格的深比较一致。
  const report = audit(lg,[bytes]);
  const reArchive = encodeArchive(lg,[bytes]);
  const again = decodeArchive(reArchive);
  const expected = audit(again.catalogue,again.packets);
  assert.equal(expected.fingerprint,report.fingerprint);
});

test('correction documents accept common alias field names and reject bad approvals',()=>{
  const aliased = structuredClone(league) as typeof league;
  (aliased as unknown as Record<string,unknown>).jerseyChanges = [{
    id:'alias-1', matchId:'creek-bay', teamId:'creek', playerId:'creek-3',
    oldJersey:3, newJersey:5, at:250, reason:'球衣撕裂',
  }];
  const parsed = parseLeague(aliased);
  assert.equal(parsed.numberChanges?.length,1);
  assert.deepEqual([parsed.numberChanges![0]!.from,parsed.numberChanges![0]!.to,parsed.numberChanges![0]!.second],[3,5,250]);
  // 别名文档也能直接交给 audit 的第三参数。
  const report = audit(league,[packet()],(aliased as unknown as Record<string,unknown>).jerseyChanges);
  assert.equal(report.matches[0]!.numberChanges.length,1);

  const badPlayer = structuredClone(league) as typeof league;
  badPlayer.numberChanges = [{ ...CHANGE, player:'creek-99' }];
  assert.throws(()=>parseLeague(badPlayer),/not registered/);

  const badAnchor = structuredClone(league) as typeof league;
  badAnchor.numberChanges = [{ ...CHANGE, from:3 }];
  assert.throws(()=>parseLeague(badAnchor),/does not match registered jersey/);

  const unknownFixture = structuredClone(league) as typeof league;
  unknownFixture.numberChanges = [{ ...CHANGE, fixture:'nope' }];
  assert.throws(()=>parseLeague(unknownFixture),/unregistered fixture/);

  const conflict = structuredClone(league) as typeof league;
  conflict.numberChanges = [
    { ...CHANGE },
    { ...CHANGE, id:'chg-c1b', to:9, second:210 },
  ];
  assert.throws(()=>parseLeague(conflict),/conflicting number approvals/);
});

async function workspace(t:TestContext): Promise<Record<string,string>> {
  const folder = await mkdtemp(join(tmpdir(),'pq-numbers-'));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const paths: Record<string,string> = Object.fromEntries(['schedule','match','pending','schedule4','devA','devB','archive','archive2']
    .map(name=>[name,join(folder,name)]));
  const all: Record<string,string> = { folder, ...paths };
  const lg = correctedLeague();
  await writeFile(paths.schedule,JSON.stringify(lg));
  await writeFile(paths.match,mainPacket());
  const pendingActions = [
    A(1,0,{kind:'start'}),
    A(2,200,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,300,{kind:'half'}), A(4,300,{kind:'resume'}), A(5,600,{kind:'finish'}),
  ];
  await writeFile(paths.pending,packet({match:'creek-bay',recorder:'field-one',serial:12,actions:pendingActions as never}));
  const lg4 = structuredClone(league) as typeof league;
  lg4.fixtures[0]!.recorders = ['field-one','field-two'];
  lg4.numberChanges = [structuredClone(CHANGE)];
  await writeFile(paths.schedule4,JSON.stringify(lg4));
  const devA = [A(1,0,{kind:'start'}),A(2,260,{kind:'goal',side:'home',actor:1,own:false}),
    A(3,300,{kind:'half'}),A(4,300,{kind:'resume'}),A(5,600,{kind:'finish'})];
  const devB = [A(1,0,{kind:'start'}),A(2,260,{kind:'goal',side:'home',actor:2,own:false}),
    A(3,300,{kind:'half'}),A(4,300,{kind:'resume'}),A(5,600,{kind:'finish'})];
  await writeFile(paths.devA,packet({match:'creek-bay',recorder:'field-one',serial:21,actions:devA as never}));
  await writeFile(paths.devB,packet({match:'creek-bay',recorder:'field-two',serial:31,actions:devB as never}));
  return all;
}

function cli(args:string[],status=0) {
  const run = spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf8',timeout:8000});
  if (run.error) {
    throw run.error;
  }
  assert.equal(run.status,status,run.stdout+'\n'+run.stderr);
  return JSON.parse(status===1 ? run.stderr : run.stdout);
}

test('CLI archive, numbers board, pending queue and reconcile all expose the correction workflow',async t=>{
  const f = await workspace(t);
  const built = cli(['archive',f.schedule,f.archive,f.match]);
  assert.equal(built.fixtures,1);
  const board = cli(['numbers',f.archive,'creek-bay']);
  assert.equal(board.score[0],3);
  const seq6 = board.timeline.find((row:{sequence:number})=>row.sequence===6);
  assert.equal(seq6.refs[0].player,'creek-1');
  assert.equal(seq6.refs[0].status,'new-number');
  assert.equal(board.register[0].players.find((p:{player:string})=>p.player==='creek-1').jersey,1);
  const players = cli(['players',f.archive,'creek-bay']);
  const p1 = players.players.find((r:{player:string})=>r.player==='creek-1');
  assert.equal(p1.goals,2);
  assert.deepEqual(p1.jerseys,[1,2]);
  const group = cli(['group',f.archive,'a']);
  const creek = group.rows.find((r:{team:string})=>r.team==='creek');
  assert.equal(creek.points,3);
  assert.equal(creek.for,3);
  const disciplineOut = cli(['discipline',f.archive,'a']);
  assert.equal(disciplineOut.records.length,1);
  assert.equal(disciplineOut.records[0].player,'creek-2');
  assert.equal(disciplineOut.records[0].dismissals[0].cause,'red');
  assert.equal(disciplineOut.records[0].dismissals[0].sequence,3);

  cli(['archive',f.schedule,f.archive2,f.pending]);
  const pending = cli(['pending',f.archive2]);
  assert.equal(pending.items.length,1);
  assert.match(pending.items[0].reason,/cannot be ordered/);
  const pendingBoard = cli(['numbers',f.archive2,'creek-bay']);
  assert.equal(pendingBoard.pending.length,1);
  assert.deepEqual(pendingBoard.score,[0,0]);

  const recon = cli(['reconcile',f.schedule4,f.devA,f.devB]);
  assert.deepEqual(recon.fixtures[0].score,[1,0]);
  assert.equal(recon.duplicates,1);
  const aliasBoard = cli(['jerseys',f.archive,'creek-bay']);
  assert.equal(aliasBoard.fixture,'creek-bay');
  // 未知命令仍按原契约报错。
  assert.equal(cli(['renumber-missing'],1).reason,'invalid');
});

test('corrected archive report can be reviewed and checked against its source bytes',async t=>{
  const f = await workspace(t);
  cli(['archive',f.schedule,f.archive,f.match]);
  const reportPath = join(f.folder,'report.json');
  cli(['review',f.archive,reportPath]);
  const saved = JSON.parse(await readFile(reportPath,'utf8'));
  assert.equal(saved.matches[0].score[0],3);
  assert.equal(saved.matches[0].numberChanges[0].to,2);
  const verified = cli(['check',f.archive,reportPath]);
  assert.equal(verified.matches,true);
  // 篡改一个已证实进球的归属不会通过复核。
  saved.matches[0].events[5].player='creek-2';
  await writeFile(reportPath,JSON.stringify(saved));
  const broken = cli(['check',f.archive,reportPath],2);
  assert.equal(broken.matches,false);
  assert.match(broken.firstDifference ?? '',/matches\[0\]\.events\[5\]\.player/);
});
