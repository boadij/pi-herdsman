import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configured,
  hasMember,
  listAnswer,
  memberAnswer,
  memberLabel,
  members,
} from "./browser/projection.ts";

test("Tool projection distinguishes configured members from Pi-relative and wildcard policies", () => {
  assert.deepEqual(members("tools", [["read, +grep"], ["-bash", "read*"]]), [
    "read",
    "grep",
    "bash",
    "read*",
  ]);
  assert.equal(listAnswer("tools", undefined), "Pi defaults");
  assert.equal(listAnswer("tools", ["+read,-bash"]), "Pi defaults · Relative policy");
  assert.equal(hasMember("tools", ["+read,-bash"], "read"), false);
  assert.equal(memberAnswer("tools", ["+read,-bash"], "read"), "Not enumerated");
  assert.equal(memberAnswer("tools", ["read*"], "read"), "Not enumerated");
  assert.equal(memberAnswer("tools", ["read*"], "read*"), "Pattern · read*");
  assert.equal(memberAnswer("excludeTools", ["write*"], "write*"), "Pattern · write*");
  assert.equal(memberAnswer("tools", ["read,grep"], "grep"), "grep");
  assert.equal(memberAnswer("tools", ["read"], "grep"), "—");
});

test("Configured visibility includes explicit empty and false values; member absence stays distinct", () => {
  const source = { supplied: { skills: [], enabled: false }, body: "" };
  assert.equal(configured("skills", source), true);
  assert.equal(configured("enabled", source), true);
  assert.equal(configured("model", source), false);
  assert.equal(configured("body", source), false);
  assert.equal(configured("body", { ...source, body: "Instructions" }), true);
  assert.deepEqual(members("skills", [["-~/skill", "+~/other"], ["~/other"]]), [
    "~/skill",
    "~/other",
  ]);
  assert.equal(memberAnswer("skills", [], "~/skill"), "—");
  assert.equal(memberAnswer("skills", ["~/other"], "~/other"), "~/other");
  assert.equal(listAnswer("skills", []), "Empty list");
});

test("Skill captions distinguish siblings without changing their exact values", () => {
  const parent = "shared-long-parent-name-";
  const alpha = "~/skills/" + parent + "alpha/SKILL.md";
  const beta = "~/skills/" + parent + "beta/SKILL.md";
  assert.match(memberLabel("skills", alpha), /alpha$/);
  assert.match(memberLabel("skills", beta), /beta$/);
  assert.equal(memberLabel("skills", "C:\\skills\\pony\\SKILL.md"), "pony");
  assert.equal(memberLabel("skills", "~/skills/legacy.md"), "~/skills/legacy.md");
  assert.equal(memberLabel("extensions", alpha), alpha);
  assert.equal(memberAnswer("skills", [alpha, beta], alpha), alpha);
});
