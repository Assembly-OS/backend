import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CAPABILITIES,
  COLUMNS,
  PERMISSIONS,
  columnOf,
  columnFor,
  may,
  reach,
} from "../src/lib/permissions.ts";
import { ROLES, isExternal, receivesTasks, isManager } from "../src/lib/types.ts";

const person = (role: (typeof ROLES)[number], login = "someone") => ({ role, login });

test("every capability has a reach for every column of TZ 4.2", () => {
  for (const capability of CAPABILITIES)
    for (const column of COLUMNS)
      assert.ok(PERMISSIONS[capability][column], `${capability} × ${column}`);
});

test("every role reads exactly one column", () => {
  for (const role of ROLES) assert.ok(COLUMNS.includes(columnOf(role)), role);
});

test("project visibility is the TZ's row", () => {
  assert.equal(reach(person("RAIS"), "viewProjects"), "yes");
  assert.equal(reach(person("BOLIM_RAHBARI"), "viewProjects"), "department");
  assert.equal(reach(person("KLASTER_RAHBARI"), "viewProjects"), "cluster");
  assert.equal(reach(person("LOYIHA_RAHBARI"), "viewProjects"), "own");
  assert.equal(reach(person("ISHCHI"), "viewProjects"), "attached");
  assert.equal(reach(person("TASHQI_LOYIHA_RAHBARI"), "viewProjects"), "own");
  assert.equal(reach(person("UYUSHMA_VAKILI"), "viewProjects"), "no");
  assert.equal(reach(person("UYUSHMA_RAISI"), "viewProjects"), "no");
});

test("the chairman's assistant reads the chairman's column", () => {
  // The default assistant login from lib/oversight.ts.
  assert.equal(columnFor(person("BOLIM_RAHBARI", "muslimbek.komiljonov")), "RAIS");
  assert.equal(columnFor(person("BOLIM_RAHBARI", "someone.else")), "BOLIM");
});

test("nobody outside the Assembly gives or takes work, or sees staff KPIs", () => {
  for (const role of ["TASHQI_LOYIHA_RAHBARI", "UYUSHMA_RAISI", "UYUSHMA_VAKILI"] as const) {
    assert.ok(isExternal(role));
    assert.equal(receivesTasks(role), false);
    assert.equal(isManager(role), false);
    assert.equal(may(person(role), "assignTasks"), false);
    assert.equal(may(person(role), "viewOthersKpi"), false);
    assert.equal(may(person(role), "globalAi"), false);
  }
});

test("the outside project lead enters stage status on his own project only", () => {
  assert.equal(reach(person("TASHQI_LOYIHA_RAHBARI"), "enterStageStatus"), "own");
  assert.equal(may(person("TASHQI_LOYIHA_RAHBARI"), "editPassport"), false);
});

test("the global AI view is a grant for department heads, never a role default", () => {
  assert.equal(reach(person("BOLIM_RAHBARI"), "globalAi"), "grant");
  assert.equal(reach(person("RAIS"), "globalAi"), "yes");
  assert.equal(may(person("ISHCHI"), "globalAi"), false);
});

/* -------------------------------------------------------------------- */
/* The management coordinator                                           */
/* -------------------------------------------------------------------- */

import { overseesWork, seesEverything } from "../src/lib/permissions.ts";
import { canManageStaff } from "../src/lib/oversight.ts";
import { crmRole } from "../src/lib/crm-access.ts";
import { canSubmitToAi } from "../src/lib/agents/access.ts";

const ASSISTANT = person("BOLIM_RAHBARI", "muslimbek.komiljonov");
const COORDINATOR = person("KOORDINATOR", "coordinator");

test("the coordinator has the assistant's reach over work, row by row", () => {
  // Every capability but staff administration reaches exactly as far as it
  // does for the assistant, who reads the chairman's column.
  for (const capability of CAPABILITIES) {
    if (capability === "manageStaff") continue;
    assert.equal(reach(COORDINATOR, capability), reach(ASSISTANT, capability), capability);
  }
  assert.ok(overseesWork(COORDINATOR));
  assert.ok(overseesWork(ASSISTANT));
  assert.ok(isManager("KOORDINATOR"));
  assert.ok(receivesTasks("KOORDINATOR"));
  assert.ok(canSubmitToAi(COORDINATOR as never));
});

test("the coordinator is not given administration", () => {
  assert.equal(may(COORDINATOR, "manageStaff"), false);
  assert.equal(seesEverything(COORDINATOR), false);
  // `canManageStaff` (staff API) and the settings routes read seesEverything.
  assert.equal(canManageStaff(COORDINATOR as never), false);
  assert.equal(crmRole(COORDINATOR), "manager");
});

test("the assistant keeps everything he had", () => {
  assert.equal(columnFor(ASSISTANT), "RAIS");
  assert.ok(seesEverything(ASSISTANT));
  assert.equal(may(ASSISTANT, "manageStaff"), true);
  assert.equal(crmRole(ASSISTANT), "admin");
});

test("ordinary staff and heads do not oversee the Assembly's work", () => {
  for (const role of ["ISHCHI", "BOLIM_RAHBARI", "KLASTER_RAHBARI", "LOYIHA_RAHBARI", "AI_LAB"] as const)
    assert.equal(overseesWork(person(role)), false, role);
  assert.equal(may(person("ISHCHI"), "assignTasks"), false);
});
