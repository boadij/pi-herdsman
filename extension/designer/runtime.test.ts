import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DesignerContext, DesignerInventory } from "./inventory.ts";
import { createDesignerRuntime, createSessionDesigner } from "./runtime.ts";

function inventory(url: URL, extra = {}) {
  return fetch(url.origin + "/api", {
    method: "POST",
    headers: {
      origin: url.origin,
      authorization: "Bearer " + url.hash.slice(1),
      "content-type": "application/json",
    },
    body: JSON.stringify({ type: "inventory", ...extra }),
  });
}

test("Designer links belong to one live Pi session, directory, trust decision and editing authority", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "designer-session-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "app.js"), "");
  writeFileSync(join(cwd, "app.css"), "");
  let id = "first";
  let trusted = false;
  let editing: DesignerContext["editing"] = "restricted";
  const designer = createSessionDesigner(() => editing, createDesignerRuntime(cwd));
  t.after(() => designer.reset());
  const notifications: string[] = [];
  const ctx = {
    hasUI: true,
    mode: "rpc",
    cwd,
    ui: { notify: (message: string) => notifications.push(message) },
    sessionManager: { getSessionId: () => id },
    isProjectTrusted: () => trusted,
  } as unknown as ExtensionContext;
  await designer.reset(ctx);
  for (const mode of ["json", "print"] as const) {
    await assert.rejects(designer.show({ ...ctx, mode, hasUI: false }), /terminal/);
  }
  assert.equal(notifications.length, 0);
  const open = async () => {
    await designer.show(ctx);
    return new URL(notifications.pop()!.split("\n").at(-1)!);
  };
  const initial = await open();
  const renewed = await open();
  assert.equal(initial.origin, renewed.origin);
  assert.equal((await inventory(initial)).status, 401);
  assert.equal((await inventory(renewed, { projectRoot: cwd })).ok, false);
  const result = (await (await inventory(renewed)).json()) as DesignerInventory;
  assert.ok(result.shared.every(({ scope }) => scope === "global"));
  assert.ok(result.definitions.every(({ definition }) => definition.category !== "agent"));
  async function revoked(url: URL) {
    assert.equal(
      await inventory(url).then(
        (response) => response.ok,
        () => false,
      ),
      false,
    );
  }
  trusted = true;
  await revoked(renewed);
  const project = await open();
  const trustedResult = (await (await inventory(project)).json()) as DesignerInventory;
  assert.ok(trustedResult.shared.some(({ scope }) => scope === "project"));
  editing = "core-lead";
  await revoked(project);
  const lead = await open();
  const begin = await inventory(lead, {
    type: "begin",
    selection: { scope: "project", audience: "agents" },
  });
  const { draftId } = (await begin.json()) as { draftId: string };
  assert.ok(draftId);
  const reopened = await open();
  assert.equal(
    ((await (await inventory(reopened, { type: "draft" })).json()) as { draftId: string }).draftId,
    draftId,
  );
  ctx.cwd = tmpdir();
  await revoked(reopened);
  ctx.cwd = cwd;
  const beforeSwitch = await open();
  assert.equal(await (await inventory(beforeSwitch, { type: "draft" })).json(), null);
  id = "second";
  await revoked(beforeSwitch);
  await assert.rejects(open(), /active Pi session/);
  await designer.reset(ctx);
  const beforeReload = await open();
  await designer.reset(ctx);
  await revoked(beforeReload);
  const beforeShutdown = await open();
  await designer.reset();
  await revoked(beforeShutdown);
  await assert.rejects(open(), /active Pi session/);
});
