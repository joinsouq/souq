// Tests for dragging cards on the Capital tab: what each drop does, and that
// nothing is emailed, approved or taken back without someone saying so.

import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalDrop } from "../artifacts/souq-capital/src/lib/capitalDrop.ts";

const STEPS = ["requested", "docs", "diligence", "approved", "sent"];
const R = { company: "elaichi co.", kind: "application", canDecide: true, contactName: "Mojo", contactEmail: "mojo@example.com", linkSent: false };

test("dropping on Docs requested names who gets the email, and asks first", () => {
  assert.deepEqual(capitalDrop("requested", "docs", R), { do: "ask", say: "Email Mojo (mojo@example.com) their document upload link?" });
  assert.equal(capitalDrop("requested", "docs", { ...R, linkSent: true }).do, "move", "a first round's link goes once, so there's nothing to ask");
  assert.equal(capitalDrop("requested", "docs", { ...R, kind: "draw", linkSent: true }).do, "ask", "every draw gets its own email");
  assert.equal(capitalDrop("requested", "docs", { ...R, contactEmail: null }).do, "no");
});

test("approving and marking money sent need an amount, in order, from someone who may", () => {
  assert.deepEqual(capitalDrop("diligence", "approved", R), { do: "form", form: "approve" });
  assert.deepEqual(capitalDrop("approved", "sent", R), { do: "form", form: "sent" });
  for (const from of ["requested", "docs"]) for (const to of ["approved", "sent"]) assert.equal(capitalDrop(from, to, R).do, "no");
  for (const [from, to] of [["diligence", "approved"], ["approved", "sent"], ["approved", "diligence"]]) assert.equal(capitalDrop(from, to, { ...R, canDecide: false }).do, "no");
});

test("every pair of columns: no drop approves, sends money or undoes either on its own", () => {
  for (const from of STEPS) for (const to of STEPS) {
    const what = capitalDrop(from, to, { ...R, linkSent: true });
    if (from === to) assert.equal(what, null);
    else if (from === "sent") assert.equal(what.do, "no");
    else if (from === "approved" || to === "approved" || to === "sent") assert.notEqual(what.do, "move", `${from} to ${to}`);
    else assert.equal(what.do, "move", `${from} to ${to}`);
  }
});
