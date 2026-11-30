import assert from "node:assert/strict";
import { test } from "node:test";
import { roleSwitchingProbe } from "./smoke-faux.mjs";
import { parseSmokeArgs } from "./smoke.mjs";

test("role-switching native acceptance requires the simulated provider", () => {
  assert.throws(() => parseSmokeArgs(["role-switching"]), /requires --simulated/);
  const args = parseSmokeArgs(["role-switching", "--simulated"]);
  assert.equal(args.scenario, "role-switching");
  assert.equal(args.simulated, true);
});

const chief = [
  "## Chief role",
  "You are the verified workspace-neutral Chief.",
  "Coordinate verified Managers and eligible independent Leads.",
].join("\n");
const lead =
  "<pi_herdsman_role>\nYou are an ordinary Lead for this Pi session.\n</pi_herdsman_role>";
const flexible = lead + "\nDelegate bounded execution work when an Agent can reasonably own it";
const orchestrate =
  lead + "\nDelegate bounded execution work to Agents whenever an Agent can reasonably own it";
const request = (profile, prompt, toolsAdded = [{ name: "codemode" }]) => [
  { role: "system", content: prompt, toolsAdded, timestamp: 1 },
  { role: "user", content: `SMOKE_ROLE_SWITCH 7 ${profile}` },
];
const finish = (messages, tools, id) => {
  const assistant = roleSwitchingProbe(messages);
  const call = assistant.content[0];
  assert.equal(call.name, "codemode");
  assert.match(call.arguments.code, /ALL_TOOLS/u);
  return roleSwitchingProbe([
    ...messages,
    assistant,
    {
      role: "toolResult",
      toolName: "codemode",
      toolCallId: id ?? call.id,
      content: `Script completed\nWall time 0.1 seconds\nOutput:\nSMOKE_ROLE_TOOLS ${JSON.stringify(tools)}`,
      isError: false,
    },
  ]);
};

test("role-switching verifies native instructions and a correlated codemode inventory", () => {
  const messages = request("chief", chief);
  const tools = ["prepare_repository", "message_staff"];
  assert.equal(finish(messages, tools).content[0].text, "SMOKE_ROLE_SWITCH_VERIFIED_7_chief");
  assert.throws(() => finish(messages, tools, "unrelated"), /Missing successful correlated/);
  assert.throws(() => roleSwitchingProbe(request("chief", chief, [])), /did not expose codemode/);
  assert.throws(
    () =>
      roleSwitchingProbe(
        request("chief", chief + "\nYou are the verified Manager for this Pi session."),
      ),
    /native system prompt/,
  );
  assert.throws(
    () => finish(messages, [...tools, "delegate_work"]),
    /native callable tool projection.*delegate_work/,
  );
});

test("role-switching probes distinguish the two ordinary Lead profiles", () => {
  finish(request("flexible", flexible), ["read"]);
  finish(request("orchestrate", orchestrate), []);
  assert.throws(() => roleSwitchingProbe(request("orchestrate", flexible)), /native system prompt/);
  assert.throws(
    () => finish(request("orchestrate", orchestrate), ["read"]),
    /native callable tool projection.*read/,
  );
});
