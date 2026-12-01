// Browser clocks and frame batching for the shared job activity display.
import type { JobActivity } from "../../shared-ui/src/activity.ts";

export interface ActivityHooks {
  onUpdate(): void;
  requestFrame?(cb: () => void): void;
  setIntervalFn?(cb: () => void, ms: number): unknown;
  clearIntervalFn?(t: unknown): void;
  nowFn?(): number;
}

export interface JobActivityTracker {
  readonly state: JobActivity;
  scheduleUpdate(): void;
  reset(url: string): void;
  touchProgress(): void;
  startHeartbeat(): void;
  stopHeartbeat(): void;
  pause(): void;
  resume(): void;
}

export function createJobActivity(hooks: ActivityHooks): JobActivityTracker {
  const now = hooks.nowFn ?? Date.now;
  const frame =
    hooks.requestFrame ??
    ((cb: () => void) => {
      try {
        if (typeof requestAnimationFrame !== "function") throw new Error("no-rAF");
        requestAnimationFrame(cb);
      } catch {
        setTimeout(cb, 0);
      }
    });
  const every = hooks.setIntervalFn ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearEvery =
    hooks.clearIntervalFn ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setInterval>));

  const state: JobActivity = { now: now() };
  let heartbeatTimer: unknown = null;
  let batchedUpdateQueued = false;

  /**
   * Coalesce burst progress into one paint per frame: tile completions call
   * this instead of update(), so N tiles finishing in the same frame render
   * once. Falls back to a zero-delay timer where rAF is unavailable (e.g.
   * node test imports).
   */
  function scheduleBatchedUpdate(): void {
    if (batchedUpdateQueued) return;
    batchedUpdateQueued = true;
    frame(() => {
      batchedUpdateQueued = false;
      hooks.onUpdate();
    });
  }

  function reset(url: string): void {
    const at = now();
    state.url = url;
    state.startedAt = at;
    state.now = at;
    state.lastProgressAt = at;
    state.paused = false;
    state.pausedAt = undefined;
    state.pausedDurationMs = 0;
  }

  function touchProgress(): void {
    const at = now();
    state.now = state.pausedAt ?? at;
    state.lastProgressAt = at;
  }

  function startHeartbeat(): void {
    stopHeartbeat();
    let lastSecond = Math.floor(now() / 1000);
    heartbeatTimer = every(() => {
      state.now = now();
      const second = Math.floor(state.now / 1000);
      if (second === lastSecond) return;
      lastSecond = second;
      scheduleBatchedUpdate();
    }, 500);
    const t = heartbeatTimer as unknown as { unref?: () => void };
    if (t && typeof t.unref === "function") {
      try {
        t.unref();
      } catch {
        // browser timers lack unref
      }
    }
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer) {
      try {
        clearEvery(heartbeatTimer);
      } catch {
        // Ignore timer errors.
      }
      heartbeatTimer = null;
    }
  }

  function pause(): void {
    if (state.paused) return;
    const at = now();
    state.paused = true;
    state.pausedAt = at;
    state.now = at;
    stopHeartbeat();
  }

  function resume(): void {
    if (!state.paused) return;
    const at = now();
    const pausedAt = state.pausedAt ?? at;
    const pausedFor = Math.max(0, at - pausedAt);
    state.paused = false;
    state.pausedAt = undefined;
    state.pausedDurationMs = (state.pausedDurationMs ?? 0) + pausedFor;
    state.lastProgressAt = (state.lastProgressAt ?? at) + pausedFor;
    state.now = at;
    startHeartbeat();
  }

  return {
    state,
    scheduleUpdate: scheduleBatchedUpdate,
    reset,
    touchProgress,
    startHeartbeat,
    stopHeartbeat,
    pause,
    resume,
  };
}
