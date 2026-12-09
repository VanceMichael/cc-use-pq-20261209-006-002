import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { league, packet } from './sample.js';

// 号码更正专题演示：球衣破损批准换号、旧设备旧号码记录、新设备新号码进球、
// 边界同秒待确认、两台设备同一进球去重。全部数据为合成数据。
const folder = await mkdtemp(join(tmpdir(), 'pitch-numbers-day-'));
const paths = Object.fromEntries(
  ['schedule', 'match', 'schedule-pending', 'pending', 'schedule-devices', 'dev-a', 'dev-b', 'archive', 'archive-pending']
    .map(name => [name, join(folder, name)]),
) as Record<string, string>;

function run(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 8000 });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expected, result.stdout + '\n' + result.stderr);
  return JSON.parse(result.status === 1 ? result.stderr : result.stdout) as Record<string, any>;
}

const row = (sequence: number, second: number, rest: Record<string, unknown>) => ({ sequence, second, ...rest });
const change = {
  id: 'chg-c1', fixture: 'creek-bay', team: 'creek', player: 'creek-1',
  from: 1, to: 2, second: 200, reason: 'jersey-damaged',
};

try {
  const schedule = structuredClone(league) as typeof league & { numberChanges: unknown[] };
  schedule.numberChanges = [change];
  await writeFile(paths.schedule, JSON.stringify(schedule));

  const mainActions = [
    row(1, 0, { kind: 'start' }),
    row(2, 40, { kind: 'goal', side: 'home', actor: 2, own: false }),
    row(3, 120, { kind: 'card', side: 'home', actor: 2, card: 'red' }),
    row(4, 200, { kind: 'remark', text: '1 号球衣破损，批准 creek-1 改用 2 号' }),
    row(5, 240, { kind: 'goal', side: 'home', actor: 1, own: false }),
    row(6, 260, { kind: 'goal', side: 'home', actor: 2, own: false }),
    row(7, 300, { kind: 'half' }),
    row(8, 300, { kind: 'substitute', side: 'home', out: 3, into: 4 }),
    row(9, 300, { kind: 'resume' }),
    row(10, 600, { kind: 'finish' }),
  ];
  await writeFile(paths.match, packet({ match: 'creek-bay', recorder: 'field-one', serial: 11, actions: mainActions as never }));

  run(['archive', paths.schedule, paths.archive, paths.match]);
  const board = run(['numbers', paths.archive, 'creek-bay']);
  assert.deepEqual(board.score, [3, 0]);
  const newNumberGoal = board.timeline.find((t: any) => t.sequence === 6);
  assert.equal(newNumberGoal.refs[0].player, 'creek-1');
  assert.equal(newNumberGoal.refs[0].status, 'new-number');
  const staleGoal = board.timeline.find((t: any) => t.sequence === 5);
  assert.equal(staleGoal.refs[0].player, 'creek-1');
  assert.equal(staleGoal.refs[0].status, 'old-number-alias');
  const earlyGoal = board.timeline.find((t: any) => t.sequence === 2);
  assert.equal(earlyGoal.refs[0].player, 'creek-2');
  const players = run(['players', paths.archive, 'creek-bay']);
  const p1 = players.players.find((p: any) => p.player === 'creek-1');
  assert.equal(p1.goals, 2);
  assert.deepEqual(p1.jerseys, [1, 2]);

  // 边界同秒、无序号锚点的动作保留待确认，不记分。
  const pendingSchedule = structuredClone(schedule);
  await writeFile(paths['schedule-pending'], JSON.stringify(pendingSchedule));
  const pendingActions = [
    row(1, 0, { kind: 'start' }),
    row(2, 200, { kind: 'goal', side: 'home', actor: 2, own: false }),
    row(3, 300, { kind: 'half' }),
    row(4, 300, { kind: 'resume' }),
    row(5, 600, { kind: 'finish' }),
  ];
  await writeFile(paths.pending, packet({ match: 'creek-bay', recorder: 'field-one', serial: 12, actions: pendingActions as never }));
  run(['archive', paths['schedule-pending'], paths['archive-pending'], paths.pending]);
  const pending = run(['pending', paths['archive-pending']]);
  assert.equal(pending.items.length, 1);
  const pendingBoard = run(['numbers', paths['archive-pending'], 'creek-bay']);
  assert.deepEqual(pendingBoard.score, [0, 0]);

  // 两台设备：旧号与新号记录的是同一进球，对账只计一次。
  const deviceSchedule = structuredClone(league) as typeof league & { recorders?: string[]; numberChanges: unknown[] };
  deviceSchedule.fixtures[0]!.recorders = ['field-one', 'field-two'];
  deviceSchedule.numberChanges = [change];
  await writeFile(paths['schedule-devices'], JSON.stringify(deviceSchedule));
  const devA = [
    row(1, 0, { kind: 'start' }),
    row(2, 260, { kind: 'goal', side: 'home', actor: 1, own: false }),
    row(3, 300, { kind: 'half' }), row(4, 300, { kind: 'resume' }), row(5, 600, { kind: 'finish' }),
  ];
  const devB = [
    row(1, 0, { kind: 'start' }),
    row(2, 260, { kind: 'goal', side: 'home', actor: 2, own: false }),
    row(3, 300, { kind: 'half' }), row(4, 300, { kind: 'resume' }), row(5, 600, { kind: 'finish' }),
  ];
  await writeFile(paths['dev-a'], packet({ match: 'creek-bay', recorder: 'field-one', serial: 21, actions: devA as never }));
  await writeFile(paths['dev-b'], packet({ match: 'creek-bay', recorder: 'field-two', serial: 31, actions: devB as never }));
  const reconcile = run(['reconcile', paths['schedule-devices'], paths['dev-a'], paths['dev-b']]);
  assert.deepEqual(reconcile.fixtures[0].score, [1, 0]);
  assert.equal(reconcile.duplicates, 1);

  console.log(JSON.stringify({
    resolvedGoals: { staleOldNumber: 'creek-1', newNumber: 'creek-1', boundaryBefore: 'creek-2' },
    mainScore: board.score,
    creekOneGoals: p1.goals,
    pendingAtBoundary: pending.items.length,
    multiDeviceScore: reconcile.fixtures[0].score,
    duplicateGoalsCollapsed: reconcile.duplicates,
  }));
} finally {
  await rm(folder, { recursive: true, force: true });
}
