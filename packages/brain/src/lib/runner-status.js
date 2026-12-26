import { readSlotCapacity } from '../slot-allocator.js';
import { observeRunnerOwnership } from './slot-ownership-count.js';

function zoneStatus(zone, occupants, spare = 0) {
  const used = occupants.length;
  const budget = used + spare;
  const slots = Array.from({ length: budget }, (_, i) => ({
    slot: i + 1, zone, occupied: i < used, active: false, ...occupants[i],
  }));
  return { budget, used, slots };
}

export async function runnerStatus() {
  const { effectiveSlots: total, userSlotsUsed, userReserve } = readSlotCapacity();
  const { cecelia, taskPool } = await observeRunnerOwnership();
  const now = Date.now();
  const taskSlot = ({ id, title, task_type, account_id, model, started_at, active }) => ({
    task_id: id, task_title: title, task_type, account_id, model, started_at, active,
    duration_ms: started_at ? now - Date.parse(started_at) : null,
  });
  const users = Array.from({ length: userSlotsUsed }, () => ({ active: true, task_title: '用户会话' }));
  const spare = Math.max(0, total - userSlotsUsed - cecelia.length - taskPool.length);
  const reserved = Math.min(spare, userReserve);
  return {
    ok: true,
    total,
    zones: {
      user: zoneStatus('user', users, reserved),
      cecelia: zoneStatus('cecelia', cecelia.map(taskSlot)),
      taskPool: zoneStatus('taskPool', taskPool.map(taskSlot), spare - reserved),
    },
    updated_at: new Date(now).toISOString(),
  };
}
