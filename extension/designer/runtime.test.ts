import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DesignerContext, DesignerInventory } from "./inventory.ts";
import { createDesignerRuntime, createSessionDesigner } from "./runtime.ts";
import { serveNotice } from "./serve.ts";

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

test("Pi TUI offers the ordered routes and only opens after the selected route prompts succeed", async () => {
  const lan = {
    address: "192.168.1.2",
    name: "fixture",
    internal: false,
    mac: "02:00:00:00:00:01",
  };
  const prompts: string[][] = [];
  const opened: string[] = [];
  let lists = 0;
  let notices = 0;
  let choices: (string | undefined)[] = [];
  let allowServe = false;
  const designer = createSessionDesigner(
    () => "tui",
    {
      open: async (_access, route) => {
        opened.push(route?.kind === "lan" ? route.selected.address : route!.kind);
        return { url: "http://127.0.0.1:1234" };
      },
      close: async () => {},
      draftAtRisk: () => undefined,
    },
    () => {
      lists++;
      return [lan];
    },
  );
  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd: tmpdir(),
    sessionManager: { getSessionId: () => "test" },
    ui: {
      select: async (_: string, options: string[]) => {
        prompts.push(options);
        return choices.shift();
      },
      confirm: async (_: string, notice: string) => {
        prompts.push([notice]);
        return allowServe;
      },
      notify: () => notices++,
    },
  } as unknown as ExtensionContext;
  await designer.reset(ctx);
  const routes = ["This computer", "Local network (LAN)", "Tailscale"];
  const interfaces = ["192.168.1.2 (fixture)"];
  await designer.show(ctx);
  choices = [""];
  await assert.rejects(designer.show(ctx), /Unknown Designer access route/);
  assert.deepEqual(prompts.splice(0), [routes, routes]);
  assert.equal(lists, 0);
  assert.equal(notices, 0);
  assert.deepEqual(opened, []);

  choices = ["Local network (LAN)"];
  await designer.show(ctx);
  await designer.show(ctx, "lan");
  choices = ["Tailscale"];
  await designer.show(ctx);
  await designer.show(ctx, "tailscale");
  assert.deepEqual(prompts.splice(0), [
    routes,
    interfaces,
    interfaces,
    routes,
    [serveNotice],
    [serveNotice],
  ]);
  assert.equal(notices, 0);
  assert.deepEqual(opened, []);

  choices = ["This computer", "Local network (LAN)", interfaces[0], "Tailscale"];
  allowServe = true;
  await designer.show(ctx);
  await designer.show(ctx);
  await designer.show(ctx);
  assert.deepEqual(prompts, [routes, routes, interfaces, routes, [serveNotice]]);
  assert.deepEqual(opened, ["loopback", lan.address, "tailscale"]);
  assert.equal(notices, 3);
});

test("cancelled or stale route changes preserve the browser link and active draft", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "designer-route-draft-"));
  writeFileSync(join(cwd, "app.js"), "");
  writeFileSync(join(cwd, "app.css"), "");
  let starts = 0;
  const runtime = createDesignerRuntime(cwd, () => {
    starts++;
    throw new Error("Synthetic transport failure");
  });
  const designer = createSessionDesigner(
    () => "tui",
    runtime,
    () => [{ address: "192.168.1.2", name: "fixture", internal: false, mac: "02:00:00:00:00:01" }],
  );
  t.after(async () => {
    await designer.reset();
    rmSync(cwd, { recursive: true, force: true });
  });
  let url: URL;
  let choice: string | undefined = "This computer";
  let allowDiscard = false;
  let duringConfirmation: (() => Promise<void>) | undefined;
  let discardPrompts = 0;
  const ctx = {
    hasUI: true,
    mode: "tui",
    cwd,
    sessionManager: { getSessionId: () => "test" },
    isProjectTrusted: () => true,
    ui: {
      select: async () => choice,
      confirm: async (title: string, notice: string) => {
        assert.match(title, /discard the active draft/);
        assert.match(notice, /discards unsaved work/);
        discardPrompts++;
        await duringConfirmation?.();
        return allowDiscard;
      },
      notify: (message: string) => {
        url = new URL(message.split("\n").at(-1)!);
      },
    },
  } as unknown as ExtensionContext;
  await designer.reset(ctx);
  await designer.show(ctx);
  const { draftId } = await (
    await inventory(url!, { type: "begin", selection: { scope: "project", audience: "agents" } })
  ).json();
  assert.ok(draftId);

  choice = undefined;
  await designer.show(ctx);
  choice = "192.168.1.2 (fixture)";
  await designer.show(ctx, "lan");
  assert.equal(discardPrompts, 1);
  assert.equal(starts, 0);
  assert.equal((await (await inventory(url!, { type: "draft" })).json()).draftId, draftId);

  allowDiscard = true;
  duringConfirmation = async () => {
    const response = await inventory(url!, {
      type: "preview",
      draftId,
      baseRevision: 0,
      revision: 1,
      change: {},
    });
    assert.equal(response.status, 200);
    const preview = await response.json();
    assert.equal(preview.revision, 1);
    assert.equal(preview.canSave, false);
  };
  await assert.rejects(designer.show(ctx, "lan"), /active Designer draft changed/);
  assert.equal(discardPrompts, 2);
  assert.equal(starts, 0);
  const retained = await (await inventory(url!, { type: "draft" })).json();
  assert.equal(retained.draftId, draftId);
  assert.equal(retained.revision, 1);

  duringConfirmation = undefined;
  await assert.rejects(designer.show(ctx, "lan"), /Synthetic transport failure/);
  assert.equal(discardPrompts, 3);
  assert.equal(starts, 1);
  await assert.rejects(inventory(url!, { type: "draft" }));
  choice = "This computer";
  await designer.show(ctx);
  assert.equal(await (await inventory(url!, { type: "draft" })).json(), null);
});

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
