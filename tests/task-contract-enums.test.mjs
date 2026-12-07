import assert from "node:assert/strict";
import test from "node:test";

import { TASK_ENUMS } from "../scripts/task-contract-enums.mjs";
import { ACTIVITY_SOURCES, PHASES, PHASE_TRANSITIONS } from "../scripts/task-phase-timing.mjs";

test("canonical TaskCenter enums are immutable, non-empty and unique", () => {
  for (const [name, values] of Object.entries(TASK_ENUMS)) {
    assert.ok(Array.isArray(values), name);
    assert.ok(Object.isFrozen(values), name);
    assert.ok(values.length > 0, name);
    assert.equal(new Set(values).size, values.length, name);
    assert.ok(values.every(value => typeof value === "string" && value.length > 0), name);
  }
});

test("phase timing exports the canonical phase, transition and activity enums", () => {
  assert.strictEqual(PHASES, TASK_ENUMS.taskPhases);
  assert.strictEqual(PHASE_TRANSITIONS, TASK_ENUMS.phaseTransitions);
  assert.strictEqual(ACTIVITY_SOURCES, TASK_ENUMS.activitySources);
});
