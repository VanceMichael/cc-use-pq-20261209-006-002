import { MatchError, int } from '../bundle/wire.js';
import { MAX_SECOND } from '../bundle/match.js';
import type { League, Team } from './register.js';

/**
 * 号码更正（球衣破损后球队批准换号）契约。
 *
 * 赛前名单的 `sheet[].jersey` 是不可变的原始登记；一条更正记录描述某位队员
 * 从登记号码 `from` 改用批准号码 `to` 的时间边界 `second`。`to` 可能恰好是
 * 另一位队员在赛前登记的号码（交还号码的边界），因此号码 -> 队员的对应关系
 * 必须按动作时点解析，而不能只看当前表。
 */
export interface JerseyChange {
  id: string;
  fixture: string;
  team: string;
  /** 换号队员的稳定运动员编号（sheet player id），更正不改身份。 */
  player: string;
  /** 赛前登记号码（破损球衣号码），必须等于该队员 sheet.jersey。 */
  from: number;
  /** 批准改用的号码。 */
  to: number;
  /** 换号边界的比赛时钟秒；与动作 second 比较判定前后。 */
  second: number;
  /** 可选：同一规范时间线中边界所锚定的动作序号（同秒时按序号排序）。 */
  sequence?: number;
  reason: string;
  /** 批准/损坏声明出处（文档或设备引用），仅作复核线索。 */
  source?: string;
}

export type NumberResolutionStatus =
  | 'registered'
  | 'old-number-alias'
  | 'new-number'
  | 'returned-owner'
  | 'pending';

export interface NumberResolution {
  status: NumberResolutionStatus;
  /** 证实归属时的运动员编号；无法证实时为 null（动作保留待确认）。 */
  playerId: string | null;
  /** 场边记录里实际写下的号码。 */
  recordedJersey: number;
  /** 按批准时间线，动作时点该队员实际穿着的号码；无法证实时为 null。 */
  wornJersey: number | null;
  changeId?: string;
  reason?: string;
}

export interface ResolveTime {
  second: number;
  sequence?: number;
}

const LIST_KEYS = [
  'numberChanges',
  'jerseyChanges',
  'numberCorrections',
  'jerseyCorrections',
  'corrections',
  'renumberings',
  'renumbers',
  'changes',
] as const;

const PLAYER_KEYS = ['player', 'playerId', 'player_id', 'athlete', 'athleteId', 'athlete_id', 'playerRef'];
const FROM_KEYS = ['from', 'old', 'oldJersey', 'oldNumber', 'fromJersey', 'originalJersey',
  'previousJersey', 'previous', 'priorJersey', 'prior', 'registeredJersey', 'damagedJersey',
  'oldJerseyNumber', 'previousNumber'];
const TO_KEYS = ['to', 'new', 'newJersey', 'newNumber', 'toJersey', 'replacementJersey',
  'approvedJersey', 'newJerseyNumber', 'targetJersey', 'assignedJersey', 'wornJersey',
  'nextJersey', 'next', 'replacement'];
const SECOND_KEYS = ['second', 'at', 'time', 'clock', 'effectiveSecond', 'effectiveAt', 'boundarySecond',
  'boundaryTime', 'matchSecond', 'atSecond', 'approvedSecond', 'effectiveAtSecond'];
const SEQUENCE_KEYS = ['sequence', 'afterSequence', 'boundarySequence', 'atSequence', 'anchorSequence'];
const REASON_KEYS = ['reason', 'cause', 'note', 'declaration', 'damageReason', 'remark'];
const ID_KEYS = ['id', 'approvalId', 'changeId', 'correctionId', 'declarationId', 'reference'];
const SOURCE_KEYS = ['source', 'declaredBy', 'approvedBy', 'authority', 'device', 'recorder', 'document'];

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MatchError('invalid', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function field(data: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function text(value: unknown, label: string, limit: number, fallback?: string): string {
  if (value === undefined || value === null) {
    if (fallback !== undefined) {
      return fallback;
    }
    throw new MatchError('invalid', `${label} is required`);
  }
  if (typeof value !== 'string' || value.trim() !== value || !value || Buffer.byteLength(value) > limit ||
      /[\p{Cc}\p{Cs}]/u.test(value)) {
    throw new MatchError('invalid', `${label} is empty, too long or contains unsupported characters`);
  }
  return value;
}

function optionalText(value: unknown, label: string, limit: number): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  return text(value, label, limit);
}

function looksLikeChange(data: Record<string, unknown>): boolean {
  const hasPlayer = PLAYER_KEYS.some(key => typeof data[key] === 'string' && (data[key] as string).length > 0);
  const hasFrom = FROM_KEYS.some(key => typeof data[key] === 'number');
  const hasTo = TO_KEYS.some(key => typeof data[key] === 'number');
  return hasPlayer && hasFrom && hasTo;
}

interface RawChangeList {
  items: unknown[];
  /** 列表来自按场次键控的映射或 fixture 条目时，键/条目自带的场次编号。 */
  implicitFixture?: string;
}

function rawChangeLists(catalogue: unknown): RawChangeList[] {
  const lists: RawChangeList[] = [];
  if (!catalogue || typeof catalogue !== 'object' || Array.isArray(catalogue)) {
    return lists;
  }
  const root = catalogue as Record<string, unknown>;
  const pushArray = (value: unknown, implicitFixture?: string): void => {
    if (Array.isArray(value)) {
      lists.push({ items: value, ...(implicitFixture ? { implicitFixture } : {}) });
    }
  };
  const pushMember = (value: unknown): void => {
    if (Array.isArray(value)) {
      pushArray(value);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      // 支持按场次编号键控的更正映射：{ 'creek-bay': [ {...} ] } 或 { 'creek-bay': {...} }。
      const record = value as Record<string, unknown>;
      for (const [mapKey, member] of Object.entries(record)) {
        if (Array.isArray(member)) {
          pushArray(member, mapKey);
        } else if (member && typeof member === 'object' && !Array.isArray(member) &&
                   looksLikeChange(member as Record<string, unknown>)) {
          lists.push({ items: [member], implicitFixture: mapKey });
        }
      }
      if (looksLikeChange(record)) {
        lists.push({ items: [record] });
      }
    }
  };
  for (const key of LIST_KEYS) {
    if (root[key] !== undefined) {
      pushMember(root[key]);
    }
  }
  // 兼容任意命名的顶层更正数组：条目具备“队员 + 旧号码 + 新号码”形状时采纳。
  for (const value of Object.values(root)) {
    if (Array.isArray(value) && value.length > 0 && value.every(item =>
      item && typeof item === 'object' && !Array.isArray(item) &&
      looksLikeChange(item as Record<string, unknown>))) {
      pushArray(value);
    }
  }
  // 更正也可以登记在单场赛程条目内（fixture.numberChanges 等）。
  if (Array.isArray(root.fixtures)) {
    for (const fixture of root.fixtures) {
      if (!fixture || typeof fixture !== 'object' || Array.isArray(fixture)) {
        continue;
      }
      const record = fixture as Record<string, unknown>;
      const fixtureId = typeof record.id === 'string' ? record.id : undefined;
      for (const key of LIST_KEYS) {
        if (Array.isArray(record[key])) {
          pushArray(record[key], fixtureId);
        } else if (record[key] && typeof record[key] === 'object') {
          pushMember(record[key]);
        }
      }
      for (const value of Object.values(record)) {
        if (Array.isArray(value) && value.length > 0 && value.every(item =>
          item && typeof item === 'object' && !Array.isArray(item) &&
          looksLikeChange(item as Record<string, unknown>))) {
          pushArray(value, fixtureId);
        }
      }
    }
  }
  return lists;
}

function normalize(raw: unknown, index: number, league: League, implicitFixture?: string): JerseyChange {
  const data = asObject(raw, `number change #${index + 1}`);
  const fixtureId = text(field(data, ['fixture', 'fixtureId', 'match', 'matchId']) ?? implicitFixture,
    'change fixture', 64);
  const fixture = league.fixtures.find(f => f.id === fixtureId);
  if (!fixture) {
    throw new MatchError('invalid', `number change references unregistered fixture ${fixtureId}`);
  }
  const playerId = text(field(data, PLAYER_KEYS), 'change player', 64);
  // 运动员编号在全联赛唯一；未显式给队时可由名单反查所属球队。
  const owningTeam = league.teams.find(t => t.sheet.some(p => p.id === playerId));
  if (!owningTeam) {
    throw new MatchError('rules', `number change player ${playerId} is not registered in the league`);
  }
  const teamField = field(data, ['team', 'teamId', 'sideTeam']);
  const teamId = teamField === undefined || teamField === null
    ? owningTeam.id
    : text(teamField, 'change team', 32);
  if (teamId !== fixture.home && teamId !== fixture.away) {
    throw new MatchError('rules', `number change team ${teamId} is not part of fixture ${fixtureId}`);
  }
  const team: Team = league.teams.find(t => t.id === teamId)!;
  const player = team.sheet.find(p => p.id === playerId);
  if (!player) {
    throw new MatchError('rules', `number change player ${playerId} is not registered for team ${teamId}`);
  }
  const from = int(field(data, FROM_KEYS), 'old jersey', 1, 99);
  const to = int(field(data, TO_KEYS), 'new jersey', 1, 99);
  if (from === to) {
    throw new MatchError('invalid', 'number change must use a different replacement jersey');
  }
  if (from !== player.jersey) {
    throw new MatchError('rules',
      `number change from ${from} does not match registered jersey ${player.jersey} of ${player.id}`);
  }
  const secondRaw = field(data, SECOND_KEYS);
  const second = secondRaw === undefined || secondRaw === null
    ? 0
    : int(secondRaw, 'change boundary second', 0, Math.min(MAX_SECOND, fixture.maximum));
  const sequenceValue = field(data, SEQUENCE_KEYS);
  const sequence = sequenceValue === undefined || sequenceValue === null
    ? undefined
    : int(sequenceValue, 'change boundary sequence', 1, 2048);
  const reason = text(field(data, REASON_KEYS), 'change reason', 200, 'jersey-damage');
  const source = optionalText(field(data, SOURCE_KEYS), 'change source', 120);
  const idValue = field(data, ID_KEYS);
  const id = idValue === undefined || idValue === null
    ? `change-${fixtureId}-${teamId}-${playerId}-${from}-${to}-${second}`
    : text(idValue, 'change id', 80);
  return { id, fixture: fixtureId, team: teamId, player: playerId, from, to, second,
    ...(sequence === undefined ? {} : { sequence }), reason,
    ...(source === undefined ? {} : { source }) };
}

function signature(change: JerseyChange): string {
  return [change.fixture, change.team, change.player, change.from, change.to, change.second,
    change.sequence ?? '', change.reason].join('|');
}

/**
 * 解析并校验赛程资料中的全部号码更正。接受规范的 `League.numberChanges`，
 * 也接受各种常见别名与嵌套位置；完全没有更正记录时返回空数组（旧比赛走旧档案）。
 */
export function parseNumberChanges(catalogue: unknown, league: League): JerseyChange[] {
  const lists: RawChangeList[] = Array.isArray(catalogue)
    ? [{ items: catalogue }]
    : rawChangeLists(catalogue);
  const collected: JerseyChange[] = [];
  const seen = new Set<string>();
  let index = 0;
  for (const list of lists) {
    for (const raw of list.items) {
      const change = normalize(raw, index, league, list.implicitFixture);
      index += 1;
      const key = signature(change);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      collected.push(change);
    }
  }
  // 同一队员同一旧号码存在互相冲突的批准（不同新号码或不同边界）必须人工处理。
  const byPlayer = new Map<string, JerseyChange>();
  const byNumber = new Map<string, JerseyChange>();
  for (const change of collected) {
    const playerKey = `${change.fixture}|${change.team}|${change.player}|${change.from}`;
    const priorPlayer = byPlayer.get(playerKey);
    if (priorPlayer && (priorPlayer.to !== change.to || priorPlayer.second !== change.second)) {
      throw new MatchError('conflict',
        `conflicting number approvals for ${change.player}: ${priorPlayer.from}->${priorPlayer.to}@${priorPlayer.second} ` +
        `vs ${change.from}->${change.to}@${change.second}`);
    }
    byPlayer.set(playerKey, change);
    const numberKey = `${change.fixture}|${change.team}|${change.to}|${change.second}`;
    const priorNumber = byNumber.get(numberKey);
    if (priorNumber && priorNumber.player !== change.player) {
      throw new MatchError('conflict',
        `number ${change.to} is approved for two players at boundary ${change.second} in ${change.fixture}`);
    }
    byNumber.set(numberKey, change);
  }
  return collected.sort((a, b) =>
    a.fixture.localeCompare(b.fixture) || a.team.localeCompare(b.team) || a.second - b.second ||
    a.from - b.from || a.to - b.to || a.id.localeCompare(b.id));
}

export function changesForFixture(league: League, fixtureId: string): JerseyChange[] {
  // 总是经过解析规范化：调用方可能传入已解析赛程，也可能直接挂载原始更正记录。
  return parseNumberChanges(league, league).filter(change => change.fixture === fixtureId);
}

type BoundaryOrder = 'before' | 'at-before-anchor' | 'at-after-anchor' | 'at-unknown' | 'after';

function boundaryOrder(at: ResolveTime, change: JerseyChange): BoundaryOrder {
  if (at.second < change.second) {
    return 'before';
  }
  if (at.second > change.second) {
    return 'after';
  }
  if (change.sequence === undefined || at.sequence === undefined) {
    return 'at-unknown';
  }
  return at.sequence <= change.sequence ? 'at-before-anchor' : 'at-after-anchor';
}

function resolution(
  status: NumberResolutionStatus,
  playerId: string | null,
  recorded: number,
  worn: number | null,
  change?: JerseyChange,
  reason?: string,
): NumberResolution {
  return {
    status, playerId, recordedJersey: recorded, wornJersey: worn,
    ...(change ? { changeId: change.id } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * 按动作时点解析一个场边号码。核心规则：
 *  - 无更正涉及的号码：回到赛前登记（原始登记始终可复核）。
 *  - 更正的 `from`（破损旧号）唯一属于换号队员；边界后仍出现旧号是旧约定记录，
 *    仍归属同一队员，实际穿着按批准时间线为新号。
 *  - 更正的 `to`（可能是他人交还的号码）：边界前归原登记队员，边界后归批准队员；
 *    同秒且缺少序号锚点时无法证实使用时点，返回 pending。
 */
export function resolveJersey(
  team: Team,
  changes: readonly JerseyChange[],
  number: number,
  at: ResolveTime,
): NumberResolution {
  const rosterOwner = team.sheet.find(player => player.jersey === number) ?? null;
  const fromChanges = changes.filter(c => c.team === team.id && c.from === number);
  const toChanges = changes.filter(c => c.team === team.id && c.to === number)
    .sort((a, b) => a.second - b.second || a.id.localeCompare(b.id));

  // 破损旧号：身份无歧义，任何时点都指向被批准换号的同一名队员。
  const fromChange = fromChanges[0];
  if (fromChange) {
    const player = team.sheet.find(p => p.id === fromChange.player) ?? null;
    const order = boundaryOrder(at, fromChange);
    if (order === 'after' || order === 'at-after-anchor') {
      return resolution('old-number-alias', player?.id ?? null, number, fromChange.to, fromChange,
        'record still uses the pre-approval jersey convention');
    }
    return resolution('registered', player?.id ?? null, number, number, fromChange,
      order === 'at-unknown' ? 'boundary second has no ordering anchor; the old number has a unique owner' : undefined);
  }

  // 未参与任何换号的普通登记号码：始终按赛前登记归属。
  if (toChanges.length === 0) {
    if (rosterOwner) {
      return resolution('registered', rosterOwner.id, number, number);
    }
    return resolution('pending', null, number, null, undefined, `jersey ${number} is not on the registered roster`);
  }

  // 被交还/重用的号码：可能先后属于原登记队员与批准换号队员（支持多次交接链）。
  const ordered = toChanges;
  const atBoundary = ordered.filter(c => c.second === at.second);
  if (atBoundary.length > 0) {
    const boundary = atBoundary.sort((a, b) => a.id.localeCompare(b.id))[0]!;
    const order = boundaryOrder(at, boundary);
    const approved = team.sheet.find(p => p.id === boundary.player) ?? null;
    if (order === 'at-before-anchor') {
      if (rosterOwner) {
        return resolution('returned-owner', rosterOwner.id, number, number, boundary,
          'action precedes the anchored handover sequence');
      }
      return resolution('pending', null, number, null, boundary, 'number has no registered owner before the handover');
    }
    if (order === 'at-after-anchor') {
      return resolution('new-number', approved?.id ?? null, number, number, boundary);
    }
    // 同一时钟秒且缺少序号锚点：边界两侧可能是两个人，使用时点无法证实。
    const candidates = [rosterOwner?.id, ...atBoundary.map(c => c.player)]
      .filter((id): id is string => Boolean(id));
    return resolution('pending', null, number, null, boundary,
      `usage at second ${at.second} cannot be ordered against the approved boundary; candidates: ${[...new Set(candidates)].join(',') || 'unknown'}`);
  }
  const prior = ordered.filter(c => c.second < at.second);
  if (prior.length > 0) {
    const boundary = prior[prior.length - 1]!;
    const approved = team.sheet.find(p => p.id === boundary.player) ?? null;
    return resolution('new-number', approved?.id ?? null, number, number, boundary);
  }
  // 早于所有交接边界：号码仍归赛前登记队员。
  if (rosterOwner) {
    const first = ordered[0];
    return resolution('returned-owner', rosterOwner.id, number, number, first,
      first ? 'before the approved handover the number still belonged to its registered player' : undefined);
  }
  return resolution('pending', null, number, null, ordered[0],
    'number has no registered owner before the change boundary');
}

/** 某队员在指定比赛时钟时点按批准时间线当前应穿的号码（用于阵容展示）。 */
export function currentJersey(team: Team, changes: readonly JerseyChange[], playerId: string, untilSecond: number): number {
  const player = team.sheet.find(p => p.id === playerId);
  if (!player) {
    throw new MatchError('not-found', `player ${playerId} is not registered for ${team.id}`);
  }
  let jersey = player.jersey;
  for (const change of changes
    .filter(c => c.team === team.id && c.player === playerId)
    .sort((a, b) => a.second - b.second || a.id.localeCompare(b.id))) {
    if (untilSecond >= change.second) {
      jersey = change.to;
    }
  }
  return jersey;
}

// 兼容别名，便于按不同命名习惯引用同一套契约。
export const parseJerseyChanges = parseNumberChanges;
export const resolveNumber = resolveJersey;
export type NumberChange = JerseyChange;
export type JerseyResolution = NumberResolution;
