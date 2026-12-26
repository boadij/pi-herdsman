import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { test, type TestContext } from "node:test";
import { loadSkills } from "@earendil-works/pi-coding-agent";
import { agentLaunchArgs } from "../agent-definitions.ts";
import { readSuggestionCatalog } from "./catalog.ts";
import { createDesignerRuntime } from "./runtime.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "designer-catalog-"));
  const home = join(root, "home"),
    profile = join(home, "active-pi"),
    project = join(root, "project");
  const env = { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: profile };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(root, { force: true, recursive: true });
  });
  return { root, home, profile, project };
}

function file(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function skill(path: string, name: string) {
  file(path, "---\nname: " + name + "\ndescription: hidden-description\n---\nhidden-body");
  return dirname(path);
}

test("Authenticated options discover bounded, insertion-ready profile and trusted-root references", async (t) => {
  const { root, home, profile, project } = fixture(t);
  const external = skill(join(root, "dotfiles", "ponytail", "SKILL.md"), "ponytail");
  const local = skill(join(profile, "skills", "nested", "usable", "SKILL.md"), "usable");
  skill(join(home, ".agents", "skills", "home-only", "SKILL.md"), "home-only");
  skill(join(home, "inactive-pi", "skills", "other", "SKILL.md"), "other");
  skill(join(project, ".agents", "skills", "project-only", "SKILL.md"), "project-only");
  skill(join(project, ".pi", "skills", "project-pi", "SKILL.md"), "project-pi");
  let deep = join(profile, "skills");
  for (let i = 0; i < 10; i++) deep = join(deep, "deep");
  skill(join(deep, "SKILL.md"), "too-deep");
  file(join(profile, "skills", "invalid", "SKILL.md"), "---\nname: without-description\n---\n");
  file(join(profile, "skills", "too-big", "SKILL.md"), "x".repeat(65 * 1024));
  const linkMode = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(external, join(profile, "skills", "ponytail"), linkMode);
  symlinkSync(local, join(home, ".agents", "skills", "duplicate"), linkMode);
  symlinkSync(join(root, "missing"), join(profile, "skills", "broken"), linkMode);
  symlinkSync(join(profile, "skills"), join(profile, "skills", "loop"), linkMode);
  const outside = skill(join(root, "unrelated", "SKILL.md"), "outside");
  symlinkSync(outside, join(project, ".agents", "skills", "outside"), linkMode);

  const marker = join(root, "executed");
  const extension = join(profile, "extensions", "manual", "index.js");
  file(
    extension,
    "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(marker) + ", 'ran');",
  );
  file(join(profile, "extensions", "typing.d.ts"), "export {};");
  file(join(project, ".pi", "extensions", "project.js"), "throw new Error('not loaded');");
  symlinkSync(dirname(extension), join(profile, "extensions", "symlinked"), linkMode);
  if (process.platform !== "win32")
    file(join(profile, "extensions", "invalid\nname.js"), "throw new Error('not loaded');");

  file(join(root, "app.js"), "");
  file(join(root, "app.css"), "");
  const runtime = createDesignerRuntime(root);
  t.after(runtime.close);
  async function options(trusted: boolean) {
    const { url } = await runtime.open(() => ({ cwd: project, editing: "tui", trusted }));
    const address = new URL(url);
    const response = await fetch(address.origin + "/api", {
      method: "POST",
      headers: {
        origin: address.origin,
        authorization: "Bearer " + address.hash.slice(1),
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "options" }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      catalog: Awaited<ReturnType<typeof readSuggestionCatalog>>;
    };
  }
  const untrusted = await options(false);
  const fromHome = (path: string) => "~/" + relative(home, path).split(sep).join("/");
  const linked = fromHome(join(profile, "skills", "ponytail", "SKILL.md"));
  assert.deepEqual(
    untrusted.catalog.skills.map((entry) => entry.value).sort(),
    [linked, fromHome(join(local, "SKILL.md")), "~/.agents/skills/home-only/SKILL.md"].sort(),
  );
  assert.deepEqual(
    untrusted.catalog.extensions.filter(({ source }) => source !== "Pi built-in"),
    [{ value: fromHome(extension), source: "Pi profile" }],
  );
  assert.ok(untrusted.catalog.extensions.some(({ value }) => value === "builtin:codemode"));
  assert.ok(
    untrusted.catalog.model.some(
      ({ value, levels }) => value === "openai/gpt-5.4" && levels?.includes("off"),
    ),
  );
  const { catalog: trusted } = await options(true);
  assert.deepEqual(
    trusted.skills
      .filter(({ source }) => source.startsWith("Project"))
      .map(({ value }) => value)
      .sort(),
    [
      join(project, ".agents", "skills", "project-only", "SKILL.md"),
      join(project, ".pi", "skills", "project-pi", "SKILL.md"),
    ].sort(),
  );
  assert.ok(
    trusted.extensions.some(
      ({ value }) => value === join(project, ".pi", "extensions", "project.js"),
    ),
  );
  assert.doesNotMatch(JSON.stringify(trusted), /hidden-description|hidden-body|executed|dotfiles/);
  assert.ok(!existsSync(marker));

  // The actual child launch compiler passes the suggestion strings unmodified.
  const args = agentLaunchArgs(
    {
      category: "agent",
      name: "test",
      path: join(root, "elsewhere", "definition.md"),
      body: "",
      frontmatter: { skills: [linked], extensions: [fromHome(extension)] },
    },
    { cwd: project },
  );
  assert.equal(args[args.indexOf("--skill") + 1], linked);
  assert.equal(args[args.indexOf("--extension") + 1], fromHome(extension));
  const loaded = loadSkills({
    cwd: project,
    agentDir: profile,
    includeDefaults: false,
    skillPaths: [linked],
  });
  assert.deepEqual(
    loaded.skills.map(({ name }) => name),
    ["ponytail"],
  );
});

test("Catalog API failure and unavailable roots do not block options discovery", async (t) => {
  const { project, home, profile } = fixture(t);
  file(join(profile, "skills"), "not a directory");
  skill(join(home, ".agents", "skills", "survives", "SKILL.md"), "survives");
  t.mock.module("@earendil-works/pi-ai/providers/all", {
    namedExports: {
      getBuiltinProviders() {
        throw new Error("unavailable");
      },
      getBuiltinModels() {
        throw new Error("unavailable");
      },
    },
  });
  const alternate = new URL("./catalog.ts?test-api-failure", import.meta.url);
  const { readSuggestionCatalog: failCatalog } = (await import(
    alternate.href
  )) as typeof import("./catalog.ts");
  const catalog = await failCatalog(project);
  assert.deepEqual(catalog.model, []);
  assert.deepEqual(catalog.skills, [
    { value: "~/.agents/skills/survives/SKILL.md", source: "Home .agents" },
  ]);
  assert.ok(catalog.tools.some(({ value }) => value === "read"));
});
