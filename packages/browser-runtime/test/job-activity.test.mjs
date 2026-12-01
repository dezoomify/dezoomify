import assert from "node:assert/strict";
import test from "node:test";
import { createJobActivity } from "../src/job-activity.ts";

function tracker(now = { at: 1000 }) {
  const frames = [];
  const intervals = [];
  let updates = 0;
  const activity = createJobActivity({
    onUpdate: () => {
      updates += 1;
    },
    requestFrame: (cb) => {
      frames.push(cb);
    },
    setIntervalFn: (cb) => {
      intervals.push(cb);
      return intervals.length;
    },
    clearIntervalFn: () => {},
    nowFn: () => now.at,
  });
  return {
    activity,
    frames,
    intervals,
    now,
    get updates() {
      return updates;
    },
  };
}

test("reset initializes the job view state", () => {
  const { activity } = tracker();
  activity.reset("https://a.test/");
  assert.equal(activity.state.url, "https://a.test/");
  assert.equal(activity.state.startedAt, 1000);
});

test("progress updates batch paints", () => {
  const t = tracker();
  t.activity.reset("https://a.test/");
  const before = t.updates;
  t.activity.touchProgress();
  assert.ok((t.activity.state.lastProgressAt ?? 0) > 0);
  assert.equal(t.updates, before);
  t.activity.scheduleUpdate();
  t.activity.scheduleUpdate();
  assert.equal(t.frames.length, 1);
  t.frames[0]?.();
  assert.equal(t.updates, before + 1);
});

test("heartbeat paints the elapsed clock once per second", () => {
  const t = tracker();
  t.activity.reset("https://a.test/");
  t.activity.startHeartbeat();
  assert.equal(t.intervals.length, 1);
  const tick = t.intervals[0];
  t.now.at += 100;
  tick();
  assert.equal(t.frames.length, 0);
  t.now.at += 900;
  tick();
  t.frames.pop()?.();
  assert.equal(t.updates, 1);
  assert.equal(t.activity.state.now, 2000);
  t.activity.stopHeartbeat();
});

test("pause excludes paused time from elapsed and stall timing", () => {
  const t = tracker();
  t.activity.reset("https://a.test/");
  t.activity.startHeartbeat();
  t.now.at += 500;
  t.activity.pause();
  assert.equal(t.activity.state.paused, true);
  assert.equal(t.activity.state.pausedAt, 1500);
  t.now.at += 5000;
  t.activity.resume();
  assert.equal(t.activity.state.paused, false);
  assert.equal(t.activity.state.pausedDurationMs, 5000);
  assert.equal(t.activity.state.lastProgressAt, 6000);
});
