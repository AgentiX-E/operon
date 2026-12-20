// Paired with-skill / without-skill transfer measurement.
//
// A generated skill is only worth shipping when it improves the paired
// no-skill arm on the same task. The strict reading matters: a task where the
// skill fails and the bare agent succeeds is negative transfer and is counted
// separately from the tasks that simply stay failed.

import { inputError, isObject, deepFreeze } from './internal.mjs';

export const SKILL_TRANSFER_SCHEMA = 'operon.apiskill.transfer/v1';

function requireTask(task, index, seen) {
  if (!isObject(task)) throw inputError(`transfer task ${index} must be an object`);
  const id = task.id;
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw inputError(`transfer task ${index} needs an id`);
  }
  const key = String(id);
  if (key === '') throw inputError(`transfer task ${index} has an empty id`);
  if (seen.has(key)) throw inputError(`duplicate transfer task id ${key}`);
  seen.add(key);
  if (typeof task.withSkill !== 'boolean' || typeof task.withoutSkill !== 'boolean') {
    throw inputError(`transfer task ${key} needs boolean withSkill and withoutSkill`);
  }
  return { id: key, withSkill: task.withSkill, withoutSkill: task.withoutSkill };
}

/**
 * Summarize paired pass/fail outcomes. Options: `tasks` array of
 * `{ id, withSkill: boolean, withoutSkill: boolean }`.
 */
export function evaluateSkillTransfer(options = {}) {
  if (!isObject(options)) throw inputError('evaluateSkillTransfer needs an options object');
  if (!Array.isArray(options.tasks) || options.tasks.length === 0) {
    throw inputError('evaluateSkillTransfer needs at least one task');
  }
  const seen = new Set();
  const records = [];
  const counts = {
    withSkill: 0, withoutSkill: 0, improved: 0, regressed: 0, unchangedPass: 0, unchangedFail: 0,
  };
  options.tasks.forEach((raw, index) => {
    const task = requireTask(raw, index, seen);
    if (task.withSkill) counts.withSkill += 1;
    if (task.withoutSkill) counts.withoutSkill += 1;
    let outcome;
    if (task.withSkill && task.withoutSkill) {
      outcome = 'unchanged-pass';
      counts.unchangedPass += 1;
    } else if (!task.withSkill && !task.withoutSkill) {
      outcome = 'unchanged-fail';
      counts.unchangedFail += 1;
    } else if (task.withSkill) {
      outcome = 'improved';
      counts.improved += 1;
    } else {
      outcome = 'regressed';
      counts.regressed += 1;
    }
    records.push({ ...task, outcome, delta: Number(task.withSkill) - Number(task.withoutSkill) });
  });
  const total = records.length;
  const withSkillRate = counts.withSkill / total;
  const withoutSkillRate = counts.withoutSkill / total;
  return deepFreeze({
    schema: SKILL_TRANSFER_SCHEMA,
    total,
    withSkillPass: counts.withSkill,
    withoutSkillPass: counts.withoutSkill,
    improved: counts.improved,
    regressed: counts.regressed,
    unchangedPass: counts.unchangedPass,
    unchangedFail: counts.unchangedFail,
    negativeTransferCount: counts.regressed,
    negativeTransferRate: counts.regressed / total,
    positiveTransferRate: counts.improved / total,
    withSkillRate,
    withoutSkillRate,
    delta: withSkillRate - withoutSkillRate,
    tasks: records,
  });
}
