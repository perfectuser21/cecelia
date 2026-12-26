let scheduled = false;
let running = false;
let pending = false;

async function drain() {
  scheduled = false;
  if (running) {
    pending = true;
    return;
  }

  running = true;
  try {
    do {
      pending = false;
      try {
        const tick = await import('../tick-loop.js');
        const result = await tick.runTickSafe('dispatch-wake');
        if (result?.skipped && result.reason === 'already_running') {
          await tick.waitForTickIdle();
          pending = true;
        }
      } catch (error) {
        console.error(`[dispatch-wake] tick failed: ${error.message}`);
      }
    } while (pending);
  } finally {
    running = false;
  }
}

export function requestDispatchWake(_reason) {
  if (scheduled) return;
  if (running) {
    pending = true;
    return;
  }
  scheduled = true;
  queueMicrotask(drain);
}
