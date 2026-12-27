import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { updateConfig } from "../extension/config.ts";
import { acquireProcessLock } from "../extension/lock.ts";
import { HERDSMAN_BUILD } from "../extension/support.ts";
import { herdsmanDataRoot, peerAttachmentPath, resultPath } from "../extension/storage.ts";
import {
  chiefMessagePath,
  coordinationMessageDelivered,
  coordinationMessageDigest,
  drainCoordinationInbox,
  hasPeerDeliveryReceipt,
  peerRuntime,
  readCoordinationMessage,
  writePeerDeliveryReceipt,
  writePeerLeadRecord as writePresence,
  writeLeadCoordinationState,
  writeProjectAssignment,
  claimManagerLease,
  supervisionRuntime,
  peerLeadLockPath,
  removePeerLeadRecord,
  type ChiefMessageRecord,
} from "../extension/supervision.ts";
import {
  listPeerCorrespondences,
  peerPayloadDigest,
  queuePeerReply,
  storePeerCorrespondence,
  type PeerCorrespondence,
} from "../extension/peer-correspondence.ts";
import { resolveRemotePeerOutboundRetry } from "../extension/peer-transport.ts";

const id = () => randomUUID();

/**
 * Manager authority records live under the OS account home, which support.ts
 * remaps to a tmp root in this test process. The bridge subprocess resolves
 * the real account home, so lease fixtures that the bridge must observe are
 * claimed (and released) under the real home, then the support remap is
 * restored for in-process state.
 */
const withRealAccountHome = <T>(operation: () => T): T => {
  const mocked = os.userInfo;
  const realHome = os.homedir();
  os.userInfo = (() => ({ ...mocked(), homedir: realHome })) as typeof os.userInfo;
  try {
    return operation();
  } finally {
    os.userInfo = mocked;
  }
};

/**
 * Isolated agent dir and bridge subprocess environment shared by the
 * mixed-role scenarios below. cleanup restores the ambient environment
 * and removes the directory; each test releases its own claims and
 * authority fixtures before calling it.
 */
const peerBridgeFixture = (prefix: string, { ssh = false }: { ssh?: boolean } = {}) => {
  const previous = [
    ["PI_CODING_AGENT_DIR", process.env.PI_CODING_AGENT_DIR],
    ["HERDR_SOCKET_PATH", process.env.HERDR_SOCKET_PATH],
    ["SSH_CONNECTION", process.env.SSH_CONNECTION],
  ] as const;
  const agentDir = mkdtempSync(join(tmpdir(), prefix));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  if (ssh) process.env.SSH_CONNECTION = "test-ssh-connection";
  const runBridge = (action: string, payload?: unknown) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "bin/peer-bridge.ts", action], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: agentDir,
        HERDR_SOCKET_PATH: socket,
        ...(ssh ? { SSH_CONNECTION: "test-ssh-connection" } : {}),
      },
      input: payload === undefined ? undefined : JSON.stringify(payload),
      encoding: "utf8",
    });
  const cleanup = () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(agentDir, { recursive: true, force: true });
  };
  return { agentDir, socket, runBridge, cleanup };
};
const writePeerLeadRecord: typeof writePresence = (runtime, presence) => {
  writeLeadCoordinationState(supervisionRuntime(presence.socket), {
    version: 1,
    build: presence.build,
    ...(presence.messagingProtocol !== undefined
      ? { messagingProtocol: presence.messagingProtocol }
      : {}),
    role: presence.role ?? "lead",
    piSessionId: presence.piSessionId,
    instanceId: presence.instanceId,
    updatedAt: presence.updatedAt,
  });
  return writePresence(runtime, presence);
};

test("bridge recovers after process death at both durable acceptance cut points", async () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-recovery-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const sessionId = id();
  const originSession = id();
  const leaseId = id();
  let claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
    name: "test Manager peer presence",
  });
  const peers = peerRuntime();
  let manager = {
    version: 2 as const,
    build: HERDSMAN_BUILD,
    role: "manager" as const,
    instanceId: randomUUID(),
    sessionKind: "ordinary" as const,
    piSessionId: sessionId,
    paneId: "pane",
    tabId: "tab",
    workspaceId: "workspace",
    socket,
    claim: claim.claim,
    updatedAt: Date.now(),
  };
  try {
    writePeerLeadRecord(peers, manager);
    const runtime = peers;
    const scenarios = [
      { cut: "pending-marker-durable", consumed: false },
      { cut: "inbox-publication-durable", consumed: false },
      { cut: "inbox-publication-durable", consumed: true },
      { cut: "pending-marker-durable", consumed: false, retargetCrash: true },
      { cut: "pending-marker-durable", consumed: false, concurrentAccept: true },
      { cut: "pending-marker-durable", consumed: false, replacement: true },
    ] as const;
    for (const scenario of scenarios) {
      const { cut, consumed } = scenario;
      const replacement = "replacement" in scenario && scenario.replacement;
      const retargetCrash = "retargetCrash" in scenario && scenario.retargetCrash;
      const concurrentAccept = "concurrentAccept" in scenario && scenario.concurrentAccept;
      const messageId = id();
      const withAttachments = cut === "inbox-publication-durable";
      const binding = { ref: "result:scout#1", canonicalRef: `result:${id()}` };
      const attachments = withAttachments
        ? [
            { name: "notes.txt", marker: "<notes>", text: "ordinary evidence" },
            {
              name: "result.txt",
              ref: binding.ref,
              marker: "<result>",
              text: "result evidence",
            },
          ].map((attachment) => ({
            ...attachment,
            sha256: createHash("sha256").update(attachment.text).digest("hex"),
          }))
        : [];
      const record = {
        version: 2 as const,
        build: manager.build,
        id: messageId,
        leaseId,
        kind: "peer_message" as const,
        fromSessionId: originSession,
        toSessionId: sessionId,
        leadSessionId: sessionId,
        text: withAttachments
          ? "message <notes> and <result>"
          : `message ${cut} ${consumed ? "consumed" : "queued"}`,
        ...(withAttachments ? { resultBindings: [binding] } : {}),
        peerSource: { role: "manager" as const },
        recipientRole: "manager" as const,
        createdAt: Date.now(),
      };
      const acceptedRecord = withAttachments
        ? {
            ...record,
            text: `message ordinary evidence and result evidence\n\nForwardable received files:\nnotes.txt: ${peerAttachmentPath("notes.txt", "ordinary evidence")}\nresult.txt: ${binding.ref} (canonical ${binding.canonicalRef})`,
          }
        : record;
      const correspondence: PeerCorrespondence = {
        id: id(),
        capability: "c".repeat(64),
        originSession,
        originGeneration: leaseId,
        recipientSession: sessionId,
        recipientGeneration: manager.claim.id,
        acceptanceId: messageId,
        originDisplay: {
          name: "Research Manager",
          workspaceLabel: "project-alpha/main",
        },
        replies: [],
      };
      const transfer = {
        record,
        attachments,
        correspondence,
        recipientClaimId: manager.claim.id,
        expectedDataRoot: herdsmanDataRoot(),
      };
      const markerDir = join(runtime.root, "peer-acceptances");
      const marker = join(
        markerDir,
        `${createHash("sha256").update(`${originSession}\0${messageId}`).digest("hex")}.json`,
      );
      if (cut === "pending-marker-durable" && !replacement && !retargetCrash && !concurrentAccept) {
        const peerPath = writePeerLeadRecord(runtime, {
          ...manager,
          build: { ...HERDSMAN_BUILD, sha256: "a".repeat(64) },
        });
        const rejectedAttachment = {
          name: "new.txt",
          marker: "<new>",
          text: "new evidence",
          sha256: createHash("sha256").update("new evidence").digest("hex"),
        };
        const rejectedTransfer = {
          ...transfer,
          record: { ...record, text: "<new>" },
          attachments: [rejectedAttachment],
        };
        for (const missing of [false, true]) {
          if (missing) {
            const { build: _build, ...unverified } = manager;
            writeFileSync(peerPath, JSON.stringify(unverified));
          }
          const stale = spawnSync(
            process.execPath,
            ["--experimental-strip-types", "bin/peer-bridge.ts", "accept"],
            {
              cwd: process.cwd(),
              env: process.env,
              input: JSON.stringify(rejectedTransfer),
              encoding: "utf8",
            },
          );
          assert.notEqual(stale.status, 0);
          assert.equal(existsSync(marker), false);
          assert.equal(existsSync(join(runtime.root, "received-evidence")), false);
          assert.equal(
            existsSync(join(herdsmanDataRoot(), "runtime", "peer-correspondences")),
            false,
          );
          assert.equal(existsSync(chiefMessagePath(runtime, sessionId, messageId)), false);
        }
        writePeerLeadRecord(runtime, manager);
      }
      const acceptCrash = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import=./bin/peer-bridge-kill-hook.test-support.mjs",
          "bin/peer-bridge.ts",
          "accept",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "test-ssh-connection",
            PEER_TEST_KILL_AFTER: cut,
          },
          input: `${JSON.stringify(transfer)}\n`,
          encoding: "utf8",
        },
      );
      assert.equal(acceptCrash.error, undefined, acceptCrash.stderr);
      assert.equal(existsSync(marker), true, acceptCrash.stderr);
      assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
      if (cut === "pending-marker-durable" && !replacement && !retargetCrash && !concurrentAccept) {
        const pending = JSON.parse(readFileSync(marker, "utf8"));
        delete pending.transfer.attachments;
        writeFileSync(marker, JSON.stringify(pending));
        const malformed = spawnSync(
          process.execPath,
          ["--experimental-strip-types", "bin/peer-bridge.ts", "accept"],
          {
            cwd: process.cwd(),
            env: process.env,
            input: `${JSON.stringify(transfer)}\n`,
            encoding: "utf8",
          },
        );
        assert.notEqual(malformed.status, 0, malformed.stderr);
        assert.match(malformed.stderr, /invalid peer transfer evidence/);
        pending.transfer.attachments = attachments;
        writeFileSync(marker, JSON.stringify(pending));
      }
      if (cut === "pending-marker-durable")
        assert.throws(
          () => readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          /Unable to read Chief message/,
        );
      else
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          acceptedRecord,
          "inbox publication must be durable before process termination",
        );
      if (process.platform === "win32") {
        assert.notEqual(acceptCrash.status, 0, acceptCrash.stderr);
      } else {
        assert.equal(acceptCrash.status, null, acceptCrash.stderr);
        assert.equal(acceptCrash.signal, "SIGKILL", cut);
      }

      if (concurrentAccept) {
        const digest = peerPayloadDigest({ record, attachments });
        const dataRoot = herdsmanDataRoot();
        // Return the stale pending bytes only after a real accept has finished.
        const preload = `
          import { strict as assert } from "node:assert";
          import { spawnSync } from "node:child_process";
          import fs from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          const read = fs.readFileSync;
          let intercepted = false;
          fs.readFileSync = (path, ...args) => {
            const contents = read(path, ...args);
            if (path === ${JSON.stringify(marker)} && !intercepted) {
              intercepted = true;
              const pending = JSON.parse(contents);
              assert.equal(pending.status, "pending");
              const accept = spawnSync(process.execPath, ["bin/peer-bridge.ts", "accept"], {
                input: JSON.stringify(pending.transfer),
                encoding: "utf8",
              });
              assert.equal(accept.status, 0, accept.stderr);
              assert.deepEqual(JSON.parse(accept.stdout), { accepted: true, id: pending.transfer.record.id });
            }
            return contents;
          };
          syncBuiltinESMExports();
        `;
        const output = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            `--import=data:text/javascript,${encodeURIComponent(preload)}`,
            "--import=./bin/peer-bridge-accepted-write-failure.test-support.mjs",
            "bin/peer-bridge.ts",
            "status",
          ],
          {
            input: JSON.stringify({
              id: messageId,
              originSession,
              recipientSession: sessionId,
              digest,
              expectedDataRoot: dataRoot,
            }),
            encoding: "utf8",
          },
        );
        assert.equal(output.status, 0, output.stderr);
        const savedMarker = JSON.parse(readFileSync(marker, "utf8"));
        assert.equal(savedMarker.status, "accepted");
        assert.equal(savedMarker.digest, digest);
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          record,
        );
        const status = JSON.parse(output.stdout);
        assert.deepEqual(status, { dataRoot, id: messageId, digest, status: "accepted" });
        assert.deepEqual(
          resolveRemotePeerOutboundRetry(
            {
              id: messageId,
              machine: { id: "test", label: "test", target: "test", reachable: true },
              dataRoot,
              session: originSession,
              claimId: leaseId,
              recipientSession: sessionId,
              digest,
              envelope: JSON.stringify(transfer),
            },
            status,
            { dataRoot, peers: [{ piSessionId: sessionId, claim: manager.claim }] },
          ),
          { kind: "accepted" },
        );
        continue;
      }

      if (cut === "inbox-publication-durable" && consumed) {
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          acceptedRecord,
        );
        let submitted = 0;
        const history = [
          {
            customType: "pi-herdsman-peer_message",
            details: {
              id: record.id,
              leaseId: record.leaseId,
              fromSessionId: record.fromSessionId,
              leadSessionId: record.leadSessionId,
              digest: coordinationMessageDigest(acceptedRecord),
            },
          },
        ];
        await drainCoordinationInbox({
          runtime,
          sessionId,
          isAuthorized: () => true,
          isDelivered: () => coordinationMessageDelivered(acceptedRecord, sessionId, history),
          sendMessage: () => {
            submitted++;
          },
          accepted: (delivered) => writePeerDeliveryReceipt(runtime, delivered),
        });
        assert.equal(submitted, 0);
        assert.equal(
          hasPeerDeliveryReceipt(
            runtime,
            sessionId,
            messageId,
            coordinationMessageDigest(acceptedRecord),
          ),
          true,
        );
        assert.throws(
          () => readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          /Unable to read Chief message/,
        );
      }
      claim.release();
      const recoverySession = replacement ? id() : sessionId;
      claim = acquireProcessLock(peerLeadLockPath(runtime, recoverySession), {
        name: "restarted test Manager peer presence",
      });
      manager = {
        ...manager,
        piSessionId: recoverySession,
        claim: claim.claim,
        updatedAt: Date.now(),
      };
      writePeerLeadRecord(runtime, manager);
      const digest = peerPayloadDigest({ record, attachments });
      const statusRequest = JSON.stringify({
        id: messageId,
        originSession,
        recipientSession: sessionId,
        digest,
        expectedDataRoot: herdsmanDataRoot(),
      });
      if (cut === "pending-marker-durable" && !replacement && !retargetCrash) {
        const before = readFileSync(marker, "utf8");
        updateConfig("peerFederationEnabled", false);
        for (const action of ["probe", "poll", "status"]) {
          const disabled = spawnSync(
            process.execPath,
            ["--experimental-strip-types", "bin/peer-bridge.ts", action],
            { input: statusRequest, encoding: "utf8" },
          );
          if (action === "status") {
            assert.equal(disabled.status, 0, disabled.stderr);
            assert.deepEqual(JSON.parse(disabled.stdout), {
              dataRoot: herdsmanDataRoot(),
              id: messageId,
              digest,
              status: "pending",
            });
          } else {
            assert.equal(disabled.status, 1, disabled.stderr);
            assert.equal(disabled.stderr.trim(), "Peer federation is disabled");
          }
        }
        assert.equal(readFileSync(marker, "utf8"), before);
        assert.equal(existsSync(chiefMessagePath(runtime, sessionId, messageId)), false);
        updateConfig("peerFederationEnabled", true);
        writePeerLeadRecord(runtime, {
          ...manager,
          build: { ...HERDSMAN_BUILD, sha256: "a".repeat(64) },
        });
        const stale = spawnSync(
          process.execPath,
          ["--experimental-strip-types", "bin/peer-bridge.ts", "status"],
          {
            cwd: process.cwd(),
            env: process.env,
            input: statusRequest,
            encoding: "utf8",
          },
        );
        assert.notEqual(stale.status, 0);
        assert.equal(readFileSync(marker, "utf8"), before);
        writePeerLeadRecord(runtime, manager);
      }
      if (retargetCrash) {
        const publishedCrash = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--import=./bin/peer-bridge-kill-hook.test-support.mjs",
            "bin/peer-bridge.ts",
            "status",
          ],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              PI_CODING_AGENT_DIR: agentDir,
              HERDR_SOCKET_PATH: socket,
              SSH_CONNECTION: "reconnected-ssh-connection",
              PEER_TEST_KILL_AFTER: "inbox-publication-durable",
            },
            input: `${statusRequest}\n`,
            encoding: "utf8",
          },
        );
        assert.equal(publishedCrash.error, undefined, publishedCrash.stderr);
        const pending = JSON.parse(readFileSync(marker, "utf8"));
        assert.equal(pending.status, "pending");
        assert.equal(pending.transfer.recipientClaimId, manager.claim.id);
        assert.equal(pending.transfer.correspondence.recipientGeneration, manager.claim.id);
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          record,
          "inbox publication must be durable before process termination",
        );
        if (process.platform === "win32") {
          assert.notEqual(publishedCrash.status, 0, publishedCrash.stderr);
        } else {
          assert.equal(publishedCrash.status, null, publishedCrash.stderr);
          assert.equal(publishedCrash.signal, "SIGKILL");
        }
        removePeerLeadRecord(runtime, sessionId, manager);
        claim.release();
      }
      if (cut === "pending-marker-durable" && !replacement) {
        const failedPublication = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--import=./bin/peer-bridge-accepted-write-failure.test-support.mjs",
            "bin/peer-bridge.ts",
            "status",
          ],
          {
            cwd: process.cwd(),
            env: {
              ...process.env,
              PI_CODING_AGENT_DIR: agentDir,
              HERDR_SOCKET_PATH: socket,
              SSH_CONNECTION: "reconnected-ssh-connection",
            },
            input: `${statusRequest}\n`,
            encoding: "utf8",
          },
        );
        assert.notEqual(failedPublication.status, 0, failedPublication.stderr);
        assert.match(failedPublication.stderr, /injected accepted marker publication failure/);
        assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
        assert.equal(
          readdirSync(join(runtime.root, "peer-acceptances")).some((name) => name.endsWith(".tmp")),
          false,
          "failed accepted-marker publication removes its exact temporary file",
        );
      }
      if (cut === "inbox-publication-durable")
        writePeerLeadRecord(runtime, {
          ...manager,
          build: { ...HERDSMAN_BUILD, sha256: "a".repeat(64) },
        });
      const correspondencePath = join(
        herdsmanDataRoot(),
        "runtime",
        "peer-correspondences",
        `${correspondence.id}.json`,
      );
      const correspondenceBefore = withAttachments ? readFileSync(correspondencePath) : undefined;
      if (withAttachments) {
        for (const path of [
          peerAttachmentPath("notes.txt", "ordinary evidence"),
          resultPath(binding.canonicalRef.slice("result:".length)),
        ]) {
          const original = readFileSync(path);
          writeFileSync(path, "corrupt");
          try {
            const rejected = spawnSync(
              process.execPath,
              ["--experimental-strip-types", "bin/peer-bridge.ts", "status"],
              {
                cwd: process.cwd(),
                env: process.env,
                input: statusRequest,
                encoding: "utf8",
              },
            );
            assert.notEqual(rejected.status, 0);
            assert.equal(readFileSync(path, "utf8"), "corrupt");
            assert.deepEqual(readFileSync(correspondencePath), correspondenceBefore);
            assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
          } finally {
            writeFileSync(path, original);
          }
        }
      }
      if (cut === "inbox-publication-durable" && !consumed) {
        const path = join(
          herdsmanDataRoot(),
          "runtime",
          "peer-correspondences",
          `${correspondence.id}.json`,
        );
        renameSync(path, `${path}.saved`);
        try {
          const missing = spawnSync(
            process.execPath,
            ["--experimental-strip-types", "bin/peer-bridge.ts", "status"],
            {
              cwd: process.cwd(),
              env: process.env,
              input: statusRequest,
              encoding: "utf8",
            },
          );
          assert.notEqual(missing.status, 0);
          assert.equal(existsSync(path), false);
          assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
        } finally {
          renameSync(`${path}.saved`, path);
        }
      }
      const output = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "bin/peer-bridge.ts", "status"],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "reconnected-ssh-connection",
          },
          input: `${statusRequest}\n`,
          encoding: "utf8",
        },
      );
      if (replacement) {
        assert.notEqual(output.status, 0, output.stderr);
        assert.match(output.stderr, /exact destination Manager is not live/);
        assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
        continue;
      }
      assert.equal(output.status, 0, output.stderr);
      if (withAttachments) {
        assert.deepEqual(readFileSync(correspondencePath), correspondenceBefore);
        assert.equal(
          JSON.parse(readFileSync(correspondencePath, "utf8")).recipientGeneration,
          correspondence.recipientGeneration,
        );
        assert.equal(
          readFileSync(peerAttachmentPath("notes.txt", "ordinary evidence"), "utf8"),
          "ordinary evidence",
        );
        assert.equal(
          readFileSync(resultPath(binding.canonicalRef.slice("result:".length)), "utf8"),
          "result evidence",
        );
      }
      if (cut === "inbox-publication-durable") writePeerLeadRecord(runtime, manager);
      assert.deepEqual(JSON.parse(output.stdout), {
        dataRoot: herdsmanDataRoot(),
        id: messageId,
        digest,
        status: "accepted",
      });
      const savedMarker = JSON.parse(readFileSync(marker, "utf8"));
      assert.equal(savedMarker.status, "accepted", cut);
      assert.deepEqual(
        listPeerCorrespondences().find((item) => item.id === correspondence.id)?.originDisplay,
        {
          name: "Research Manager",
          workspaceLabel: "project-alpha/main",
        },
        "bridge acceptance persists advisory origin display metadata",
      );
      assert.equal(savedMarker.digest, digest, "recovery preserves transfer digest");
      if (cut === "pending-marker-durable") {
        if (retargetCrash) {
          assert.equal(
            listPeerCorrespondences().find((item) => item.acceptanceId === messageId)
              ?.recipientGeneration,
            manager.claim.id,
            "published recovery keeps the retargeted generation while offline",
          );
          claim = acquireProcessLock(peerLeadLockPath(runtime, sessionId), {
            name: "restarted test Manager after offline acceptance",
          });
          manager = { ...manager, claim: claim.claim, updatedAt: Date.now() };
          writePeerLeadRecord(runtime, manager);
          continue;
        }
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          record,
          cut,
        );
      } else if (consumed) {
        assert.throws(
          () => readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          /Unable to read Chief message/,
          "recovery must not republish a consumed Pi message",
        );
      } else {
        assert.deepEqual(
          readCoordinationMessage(chiefMessagePath(runtime, sessionId, messageId)),
          acceptedRecord,
          "recovery accepts the exact still-published inbox record",
        );
      }
    }
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("partial pending-marker write leaves no final marker and identical retry succeeds", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-partial-marker-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const sessionId = id();
  const originSession = id();
  const leaseId = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
    name: "test Manager peer presence",
  });
  try {
    const runtime = peerRuntime();
    const manager = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      role: "manager" as const,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, manager);
    const record = {
      version: 2 as const,
      build: manager.build,
      id: id(),
      leaseId,
      kind: "peer_message" as const,
      fromSessionId: originSession,
      toSessionId: sessionId,
      leadSessionId: sessionId,
      text: "retry after partial marker write",
      peerSource: { role: "manager" as const },
      recipientRole: "manager" as const,
      createdAt: Date.now(),
    };
    const transfer = {
      record,
      attachments: [],
      correspondence: {
        id: id(),
        capability: "c".repeat(64),
        originSession,
        originGeneration: leaseId,
        recipientSession: sessionId,
        recipientGeneration: manager.claim.id,
        acceptanceId: record.id,
        replies: [],
      },
      recipientClaimId: manager.claim.id,
      expectedDataRoot: herdsmanDataRoot(),
    };
    const marker = join(
      runtime.root,
      "peer-acceptances",
      `${createHash("sha256").update(`${originSession}\0${record.id}`).digest("hex")}.json`,
    );
    const run = (fail: boolean, payload = transfer) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          ...(fail ? ["--import=./bin/peer-bridge-write-failure.test-support.mjs"] : []),
          "bin/peer-bridge.ts",
          "accept",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "test-ssh-connection",
          },
          input: `${JSON.stringify(payload)}\n`,
          encoding: "utf8",
        },
      );
    updateConfig("peerFederationEnabled", false);
    const disabled = run(false);
    assert.equal(disabled.status, 1, disabled.stderr);
    assert.equal(disabled.stderr.trim(), "Peer federation is disabled");
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(chiefMessagePath(runtime, sessionId, record.id)), false);
    updateConfig("peerFederationEnabled", true);

    const failed = run(true);
    assert.notEqual(failed.status, 0, failed.stderr);
    assert.match(failed.stderr, /injected pending marker temp write failure/);
    assert.equal(existsSync(marker), false);
    const retried = run(false);
    assert.equal(retried.status, 0, retried.stderr);
    assert.deepEqual(
      readCoordinationMessage(chiefMessagePath(runtime, sessionId, record.id)),
      record,
    );
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "accepted");
    const conflicting = run(false, {
      ...transfer,
      record: { ...record, text: "conflicting retry" },
    });
    assert.notEqual(conflicting.status, 0);
    assert.match(conflicting.stderr, /conflicting peer message identity/);

    const correspondence = transfer.correspondence;
    const replyId = id();
    queuePeerReply(correspondence, replyId, "durable reply");
    const request = {
      ...correspondence,
      expectedDataRoot: herdsmanDataRoot(),
      replyId,
    };
    const correspondenceAction = (action: string) =>
      spawnSync(process.execPath, ["--experimental-strip-types", "bin/peer-bridge.ts", action], {
        input: JSON.stringify(request),
        encoding: "utf8",
      });
    assert.equal(correspondenceAction("poll").status, 0);
    updateConfig("peerCommunicationEnabled", false);
    const blockedPoll = correspondenceAction("poll");
    assert.equal(blockedPoll.stderr.trim(), "Peer federation is disabled");
    assert.equal(correspondenceAction("ack").status, 0);
    assert.equal(correspondenceAction("finalize").status, 0);
    assert.equal(
      listPeerCorrespondences().find((item) => item.id === correspondence.id)?.finalized,
      true,
    );
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("bridge accepts a different-build ordinary Lead and rechecks protocol and assignment at publication", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-ordinary-lead-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const sessionId = id();
  const originSession = id();
  const leaseId = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
    name: "test ordinary Lead peer presence",
  });
  try {
    const runtime = peerRuntime();
    const lead = {
      version: 2 as const,
      build: { ...HERDSMAN_BUILD, sha256: "a".repeat(64) },
      messagingProtocol: 1,
      role: "lead" as const,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, lead);
    const record: ChiefMessageRecord = {
      version: 2 as const,
      build: { ...HERDSMAN_BUILD, version: "0.1.0", sha256: "b".repeat(64) },
      messagingProtocol: 1,
      id: id(),
      leaseId,
      kind: "peer_message" as const,
      fromSessionId: originSession,
      toSessionId: sessionId,
      leadSessionId: sessionId,
      text: "ordinary Lead acceptance",
      peerSource: { role: "lead", remoteOrdinary: true },
      recipientRole: "lead",
      createdAt: Date.now(),
    };
    const correspondence: PeerCorrespondence = {
      messagingProtocol: 1,
      id: id(),
      capability: "c".repeat(64),
      role: "lead",
      originSession,
      originGeneration: leaseId,
      recipientSession: sessionId,
      recipientGeneration: lead.claim.id,
      acceptanceId: record.id,
      replies: [],
    };
    const transfer = {
      record,
      attachments: [],
      correspondence,
      recipientClaimId: lead.claim.id,
      expectedDataRoot: herdsmanDataRoot(),
    };
    const run = (payload: typeof transfer, hook?: string) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          ...(hook ? [`--import=data:text/javascript,${encodeURIComponent(hook)}`] : []),
          "bin/peer-bridge.ts",
          "accept",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "test-ssh-connection",
          },
          input: `${JSON.stringify(payload)}\n`,
          encoding: "utf8",
        },
      );
    const strictRecord: ChiefMessageRecord = { ...record, id: id(), exactBuildRequired: true };
    const strict = run({
      ...transfer,
      record: strictRecord,
      correspondence: { ...correspondence, id: id(), acceptanceId: strictRecord.id },
    });
    assert.notEqual(strict.status, 0);
    assert.equal(existsSync(chiefMessagePath(runtime, sessionId, strictRecord.id)), false);
    const accepted = run(transfer);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(JSON.parse(accepted.stdout), {
      accepted: true,
      id: record.id,
    });
    assert.deepEqual(
      readCoordinationMessage(chiefMessagePath(runtime, sessionId, record.id)),
      record,
    );

    const legacyRecipient = { ...lead, messagingProtocol: undefined };
    const legacyTransfer = {
      ...transfer,
      record: { ...record, id: id() },
      correspondence: { ...correspondence, id: id() },
    };
    legacyTransfer.correspondence.acceptanceId = legacyTransfer.record.id;
    writePeerLeadRecord(runtime, legacyRecipient);
    const incompatibleLegacy = run(legacyTransfer);
    assert.notEqual(incompatibleLegacy.status, 0);
    assert.equal(existsSync(chiefMessagePath(runtime, sessionId, legacyTransfer.record.id)), false);

    // Sender and legacy recipient match; the v1 bridge is a third build.
    writePeerLeadRecord(runtime, { ...legacyRecipient, build: record.build });
    const compatibleLegacy = run(legacyTransfer);
    assert.equal(compatibleLegacy.status, 0, compatibleLegacy.stderr);
    assert.deepEqual(JSON.parse(compatibleLegacy.stdout), {
      accepted: true,
      id: legacyTransfer.record.id,
    });
    writePeerLeadRecord(runtime, lead);

    const buildRaceRecord = { ...record, id: id() };
    const buildRaceCorrespondence = {
      ...correspondence,
      id: id(),
      acceptanceId: buildRaceRecord.id,
    };
    const buildRaceTransfer = {
      ...transfer,
      record: buildRaceRecord,
      correspondence: buildRaceCorrespondence,
    };
    const staleLead = {
      ...lead,
      messagingProtocol: 2,
    };
    const buildHook = `import { setPeerAcceptanceFaultHookForTests } from ${JSON.stringify(new URL("./peer-bridge-fault-seam.ts", import.meta.url).href)}; import { writePeerLeadRecord, peerRuntime } from ${JSON.stringify(new URL("../extension/supervision.ts", import.meta.url).href)}; setPeerAcceptanceFaultHookForTests((cutPoint) => { if (cutPoint === "pending-marker-durable") writePeerLeadRecord(peerRuntime(), ${JSON.stringify(staleLead)}); });`;
    const buildRace = run(buildRaceTransfer, buildHook);
    assert.notEqual(buildRace.status, 0);
    assert.equal(existsSync(chiefMessagePath(runtime, sessionId, buildRaceRecord.id)), false);
    assert.equal(
      listPeerCorrespondences().some((item) => item.id === buildRaceCorrespondence.id),
      false,
    );
    writePeerLeadRecord(runtime, lead);
    const recoveredBuildRace = run(buildRaceTransfer);
    assert.equal(recoveredBuildRace.status, 0, recoveredBuildRace.stderr);
    assert.deepEqual(
      readCoordinationMessage(chiefMessagePath(runtime, sessionId, buildRaceRecord.id)),
      buildRaceRecord,
    );

    const assignmentHook = `import { setPeerAcceptanceFaultHookForTests } from ${JSON.stringify(new URL("./peer-bridge-fault-seam.ts", import.meta.url).href)}; import { writeProjectAssignment, supervisionRuntime } from ${JSON.stringify(new URL("../extension/supervision.ts", import.meta.url).href)}; setPeerAcceptanceFaultHookForTests((cutPoint) => { if (cutPoint === "pending-marker-durable") writeProjectAssignment(supervisionRuntime(), { version: 2, id: ${JSON.stringify(sessionId)}, repoKey: "race-repo", branch: "assigned-after-discovery", text: "assignment changed before publication" }); });`;
    const racedRecord = { ...record, id: id() };
    const raced = run(
      {
        ...transfer,
        record: racedRecord,
        correspondence: {
          ...correspondence,
          id: id(),
          acceptanceId: racedRecord.id,
        },
      },
      assignmentHook,
    );
    assert.notEqual(raced.status, 0);
    assert.match(raced.stderr, /exact correspondence recipient is not live or authorized/);
    assert.throws(
      () => readCoordinationMessage(chiefMessagePath(runtime, sessionId, racedRecord.id)),
      /Unable to read Chief message/,
      "assignment added after discovery must reject before inbox publication",
    );
    rmSync(supervisionRuntime().assignments, { recursive: true, force: true });

    const assignments = supervisionRuntime().assignments;
    const hook = `import { mkdirSync } from 'node:fs'; import { setPendingMarkerPublishHookForTests } from ${JSON.stringify(new URL("./peer-bridge-fault-seam.ts", import.meta.url).href)}; setPendingMarkerPublishHookForTests(() => mkdirSync(${JSON.stringify(join(assignments, "unexpected"))}, { recursive: true }));`;
    const changed = run(
      {
        ...transfer,
        record: { ...record, id: id() },
        correspondence: { ...correspondence, id: id(), acceptanceId: id() },
      },
      hook,
    );
    assert.notEqual(changed.status, 0);
    assert.match(changed.stderr, /Unexpected project assignment repository entry/);

    const transition = run({
      ...transfer,
      record: { ...record, id: id(), peerSource: { role: "manager" as const } },
      correspondence: { ...correspondence, id: id(), acceptanceId: id() },
    });
    assert.notEqual(transition.status, 0);
    assert.match(transition.stderr, /peer source role does not match correspondence role/);
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("bridge binds mixed roles on accept and rejects wrong-role recovery for the same sessions", () => {
  const { agentDir, socket, runBridge, cleanup } = peerBridgeFixture("peer-bridge-mixed-roles-", {
    ssh: true,
  });
  const managerId = id();
  const leadId = id();
  const managerOrigin = id();
  const leadOrigin = id();
  const managerLease = id();
  const leadLease = id();
  let managerClaimRelease: (() => void) | undefined;
  const managerClaim = acquireProcessLock(peerLeadLockPath(peerRuntime(), managerId), {
    name: "mixed test Manager",
  });
  const leadClaim = acquireProcessLock(peerLeadLockPath(peerRuntime(), leadId), {
    name: "mixed test Lead",
  });
  try {
    updateConfig("peerFederationEnabled", true);
    const runtime = peerRuntime();
    const presence = (session: string, role: "manager" | "lead", claim: typeof managerClaim) => ({
      version: 2 as const,
      build: HERDSMAN_BUILD,
      role,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: session,
      paneId: "pane-" + role + "-" + session.slice(0, 8),
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      group:
        role === "manager"
          ? { repoKey: join(agentDir, "repo"), primaryWorkspaceId: "workspace" }
          : null,
      claim: claim.claim,
      updatedAt: Date.now(),
    });
    writePeerLeadRecord(runtime, presence(managerId, "manager", managerClaim));
    writePeerLeadRecord(runtime, presence(leadId, "lead", leadClaim));
    // Active-Manager authority is the strict live descriptor bound to the
    // exact presence session/placement/repository, not presence alone.
    const managerAuthority = withRealAccountHome(() =>
      claimManagerLease(
        {
          build: HERDSMAN_BUILD,
          piSessionId: managerId,
          paneId: "pane-manager-" + managerId.slice(0, 8),
          tabId: "tab",
          workspaceId: "workspace",
          repoKey: join(agentDir, "repo"),
          canonicalRepoKey: join(agentDir, "repo"),
        },
        supervisionRuntime(socket),
      ),
    );
    managerClaimRelease = () => withRealAccountHome(() => managerAuthority.release());
    const transferFor = (kind: "managerToLead" | "leadToManager") => {
      const toLead = kind === "managerToLead";
      const record = {
        version: 2 as const,
        build: HERDSMAN_BUILD,
        id: id(),
        leaseId: toLead ? managerLease : leadLease,
        kind: "peer_message" as const,
        fromSessionId: toLead ? managerOrigin : leadOrigin,
        toSessionId: toLead ? leadId : managerId,
        leadSessionId: toLead ? leadId : managerId,
        text: kind,
        peerSource: toLead
          ? { role: "manager" as const }
          : { role: "lead" as const, remoteOrdinary: true as const },
        recipientRole: (toLead ? "lead" : "manager") as "lead" | "manager",
        createdAt: Date.now(),
      };
      const correspondence = {
        id: id(),
        capability: "d".repeat(64),
        originRole: (toLead ? "manager" : "lead") as "manager" | "lead",
        recipientRole: (toLead ? "lead" : "manager") as "lead" | "manager",
        originSession: record.fromSessionId,
        originGeneration: record.leaseId,
        recipientSession: record.toSessionId,
        recipientGeneration: (toLead ? leadClaim : managerClaim).claim.id,
        acceptanceId: record.id,
        replies: [] as never[],
      };
      return {
        record,
        attachments: [] as never[],
        correspondence,
        recipientClaimId: correspondence.recipientGeneration,
        expectedDataRoot: herdsmanDataRoot(),
      };
    };
    for (const kind of ["managerToLead", "leadToManager"] as const) {
      const transfer = transferFor(kind);
      const accepted = runBridge("accept", transfer);
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.deepEqual(
        readCoordinationMessage(
          chiefMessagePath(runtime, transfer.record.toSessionId, transfer.record.id),
        ),
        transfer.record,
      );
      const stored = listPeerCorrespondences().find(
        (item) => item.id === transfer.correspondence.id,
      );
      assert.equal(stored?.originRole, kind === "managerToLead" ? "manager" : "lead");
      assert.equal(stored?.recipientRole, kind === "managerToLead" ? "lead" : "manager");
    }
    // Substituting either bound role for the exact same sessions is rejected before publication.
    const substituted = transferFor("managerToLead");
    const badCorrespondence = runBridge("accept", {
      ...substituted,
      record: { ...substituted.record, id: id() },
      correspondence: { ...substituted.correspondence, id: id(), recipientRole: "manager" },
    });
    assert.notEqual(badCorrespondence.status, 0);
    assert.match(badCorrespondence.stderr, /peer source role does not match correspondence role/);
    const badRecord = transferFor("leadToManager");
    const badRecordRun = runBridge("accept", {
      ...badRecord,
      record: { ...badRecord.record, recipientRole: "lead" },
    });
    assert.notEqual(badRecordRun.status, 0);
    assert.match(badRecordRun.stderr, /peer source role does not match correspondence role/);
    assert.equal(
      existsSync(chiefMessagePath(runtime, badRecord.record.toSessionId, badRecord.record.id)),
      false,
    );
    const partial = transferFor("managerToLead");
    const { recipientRole: _drop, ...partialCorrespondence } = partial.correspondence;
    const partialRun = runBridge("accept", { ...partial, correspondence: partialCorrespondence });
    assert.notEqual(partialRun.status, 0);
    assert.match(partialRun.stderr, /peer source role does not match correspondence role/);
    // Recovery for the exact sessions fails with wrong stated roles, then
    // succeeds with the bound roles and again with a legacy role-free request.
    const storedMixed = listPeerCorrespondences().find(
      (item) => item.originSession === managerOrigin,
    );
    assert.ok(storedMixed);
    const newOriginGeneration = id();
    const recoverRequest = (roles: object, fromGeneration: string, toGeneration: string) => ({
      id: storedMixed.id,
      expectedDataRoot: herdsmanDataRoot(),
      capability: storedMixed.capability,
      originSession: storedMixed.originSession,
      originGeneration: toGeneration,
      previousOriginGeneration: fromGeneration,
      recipientSession: storedMixed.recipientSession,
      recipientGeneration: storedMixed.recipientGeneration,
      ...roles,
    });
    const wrongRole = runBridge(
      "recover",
      recoverRequest(
        { originRole: "lead", recipientRole: "lead" },
        storedMixed.originGeneration,
        newOriginGeneration,
      ),
    );
    assert.notEqual(wrongRole.status, 0);
    assert.match(wrongRole.stderr, /exact correspondence recipient is not live or authorized/);
    const recovered = runBridge(
      "recover",
      recoverRequest(
        { originRole: "manager", recipientRole: "lead" },
        storedMixed.originGeneration,
        newOriginGeneration,
      ),
    );
    assert.equal(recovered.status, 0, recovered.stderr);
    const legacyRecovered = runBridge(
      "recover",
      recoverRequest({}, newOriginGeneration, storedMixed.originGeneration),
    );
    assert.equal(legacyRecovered.status, 0, legacyRecovered.stderr);
    const wrongRolePoll = runBridge("poll", {
      id: storedMixed.id,
      expectedDataRoot: herdsmanDataRoot(),
      capability: storedMixed.capability,
      originSession: storedMixed.originSession,
      originGeneration: storedMixed.originGeneration,
      recipientSession: storedMixed.recipientSession,
      recipientGeneration: storedMixed.recipientGeneration,
      originRole: "manager",
      recipientRole: "manager",
    });
    assert.notEqual(wrongRolePoll.status, 0);
  } finally {
    managerClaimRelease?.();
    managerClaim.release();
    leadClaim.release();
    cleanup();
  }
});
test("bridge withholds mixed accept without owner-verified recipient eligibility", () => {
  const { agentDir, socket, runBridge, cleanup } = peerBridgeFixture("peer-bridge-eligibility-", {
    ssh: true,
  });
  const claims: Array<ReturnType<typeof acquireProcessLock>> = [];
  try {
    updateConfig("peerFederationEnabled", true);
    const runtime = peerRuntime();
    const repoKey = join(agentDir, "repo");
    const addPresence = (
      session: string,
      role: "manager" | "lead",
      group: { repoKey: string; primaryWorkspaceId: string } | null | undefined,
      workspaceId = "workspace",
    ) => {
      const claim = acquireProcessLock(peerLeadLockPath(runtime, session), {
        name: "eligibility test peer",
      });
      claims.push(claim);
      writePeerLeadRecord(runtime, {
        version: 2 as const,
        build: HERDSMAN_BUILD,
        role,
        instanceId: randomUUID(),
        sessionKind: "ordinary" as const,
        piSessionId: session,
        paneId: "pane-" + role + "-" + session.slice(0, 8),
        tabId: "tab",
        workspaceId,
        socket,
        ...(group === undefined ? {} : { group }),
        claim: claim.claim,
        updatedAt: Date.now(),
      });
      return claim.claim.id;
    };
    const transferFor = (
      originRole: "manager" | "lead",
      recipientSession: string,
      recipientClaimId: string,
      recipientRole: "lead" | "manager",
    ) => {
      const record = {
        version: 2 as const,
        build: HERDSMAN_BUILD,
        id: id(),
        leaseId: id(),
        kind: "peer_message" as const,
        fromSessionId: id(),
        toSessionId: recipientSession,
        leadSessionId: recipientSession,
        text: "eligibility",
        peerSource:
          originRole === "manager"
            ? ({ role: "manager" } as const)
            : ({ role: "lead", remoteOrdinary: true } as const),
        recipientRole,
        createdAt: Date.now(),
      };
      const correspondence = {
        id: id(),
        capability: "e".repeat(64),
        originRole,
        recipientRole,
        originSession: record.fromSessionId,
        originGeneration: record.leaseId,
        recipientSession,
        recipientGeneration: recipientClaimId,
        acceptanceId: record.id,
        replies: [] as never[],
      };
      return {
        record,
        attachments: [] as never[],
        correspondence,
        recipientClaimId,
        expectedDataRoot: herdsmanDataRoot(),
      };
    };
    const linkedLead = id();
    const linkedClaim = addPresence(linkedLead, "lead", {
      repoKey,
      primaryWorkspaceId: "other-ws",
    });
    const linkedTransfer = transferFor("manager", linkedLead, linkedClaim, "lead");
    const linkedRun = runBridge("accept", linkedTransfer);
    assert.notEqual(linkedRun.status, 0);
    assert.match(linkedRun.stderr, /exact correspondence recipient is not live or authorized/);
    assert.equal(
      existsSync(chiefMessagePath(runtime, linkedLead, linkedTransfer.record.id)),
      false,
    );
    const unknownLead = id();
    const unknownClaim = addPresence(unknownLead, "lead", undefined);
    const unknownRun = runBridge(
      "accept",
      transferFor("manager", unknownLead, unknownClaim, "lead"),
    );
    assert.notEqual(unknownRun.status, 0);
    const primaryLead = id();
    const primaryClaim = addPresence(primaryLead, "lead", {
      repoKey,
      primaryWorkspaceId: "workspace",
    });
    const primaryTransfer = transferFor("manager", primaryLead, primaryClaim, "lead");
    const primaryRun = runBridge("accept", primaryTransfer);
    assert.equal(primaryRun.status, 0, primaryRun.stderr);
    assert.deepEqual(
      readCoordinationMessage(chiefMessagePath(runtime, primaryLead, primaryTransfer.record.id)),
      primaryTransfer.record,
    );
    const linkedManager = id();
    const linkedManagerClaim = addPresence(linkedManager, "manager", {
      repoKey,
      primaryWorkspaceId: "other-ws",
    });
    const linkedManagerRun = runBridge(
      "accept",
      transferFor("lead", linkedManager, linkedManagerClaim, "manager"),
    );
    assert.notEqual(linkedManagerRun.status, 0);
    assert.match(
      linkedManagerRun.stderr,
      /exact correspondence recipient is not live or authorized/,
    );
    const sameRoleTransfer = transferFor("lead", linkedLead, linkedClaim, "lead");
    const sameRoleRun = runBridge("accept", sameRoleTransfer);
    assert.equal(sameRoleRun.status, 0, sameRoleRun.stderr);
  } finally {
    for (const claim of claims) claim.release();
    cleanup();
  }
});

test("probe reports only owner-verified mixed eligibility flags", () => {
  const { agentDir, socket, runBridge, cleanup } = peerBridgeFixture(
    "peer-bridge-probe-eligibility-",
  );
  let managerAuthorityRelease: (() => void) | undefined;
  const claims: Array<ReturnType<typeof acquireProcessLock>> = [];
  try {
    updateConfig("peerFederationEnabled", true);
    const runtime = peerRuntime();
    const addPresence = (
      session: string,
      role: "manager" | "lead",
      group: { repoKey: string; primaryWorkspaceId: string } | null | undefined,
      workspaceId = "workspace",
    ) => {
      const claim = acquireProcessLock(peerLeadLockPath(runtime, session), {
        name: "probe eligibility peer",
      });
      claims.push(claim);
      writePeerLeadRecord(runtime, {
        version: 2 as const,
        build: HERDSMAN_BUILD,
        role,
        instanceId: randomUUID(),
        sessionKind: "ordinary" as const,
        piSessionId: session,
        paneId: "pane-" + role + "-" + session.slice(0, 8),
        tabId: "tab",
        workspaceId,
        socket,
        ...(group === undefined ? {} : { group }),
        claim: claim.claim,
        updatedAt: Date.now(),
      });
    };
    const nonGitLead = id();
    const primaryLead = id();
    const linkedLead = id();
    const unknownLead = id();
    const activeManager = id();
    const plainManager = id();
    const unboundManager = id();
    addPresence(nonGitLead, "lead", null);
    addPresence(
      primaryLead,
      "lead",
      { repoKey: join(agentDir, "repo-p"), primaryWorkspaceId: "ws-p" },
      "ws-p",
    );
    addPresence(
      linkedLead,
      "lead",
      { repoKey: join(agentDir, "repo-p"), primaryWorkspaceId: "ws-p" },
      "ws-linked",
    );
    addPresence(unknownLead, "lead", undefined);
    addPresence(
      activeManager,
      "manager",
      { repoKey: join(agentDir, "repo-m"), primaryWorkspaceId: "ws-m" },
      "ws-m",
    );
    addPresence(plainManager, "manager", undefined);
    addPresence(
      unboundManager,
      "manager",
      { repoKey: join(agentDir, "repo-u"), primaryWorkspaceId: "ws-u" },
      "ws-u",
    );
    const boundManagerAuthority = withRealAccountHome(() =>
      claimManagerLease(
        {
          build: HERDSMAN_BUILD,
          piSessionId: activeManager,
          paneId: "pane-manager-" + activeManager.slice(0, 8),
          tabId: "tab",
          workspaceId: "ws-m",
          repoKey: join(agentDir, "repo-m"),
          canonicalRepoKey: join(agentDir, "repo-m"),
        },
        supervisionRuntime(socket),
      ),
    );
    managerAuthorityRelease = () => withRealAccountHome(() => boundManagerAuthority.release());
    const probe = runBridge("probe");
    assert.equal(probe.status, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.ordinaryLeadsComplete, true);
    const bySession = new Map<
      string,
      { piSessionId: string; independentLead?: boolean; activeManager?: boolean }
    >(
      result.peers.map(
        (peer: { piSessionId: string; independentLead?: boolean; activeManager?: boolean }) => [
          peer.piSessionId,
          peer,
        ],
      ),
    );
    assert.equal(bySession.get(nonGitLead)?.independentLead, true);
    assert.equal(bySession.get(primaryLead)?.independentLead, true);
    assert.equal(Object.hasOwn(bySession.get(linkedLead) ?? {}, "independentLead"), false);
    assert.equal(Object.hasOwn(bySession.get(unknownLead) ?? {}, "independentLead"), false);
    assert.equal(bySession.get(activeManager)?.activeManager, true);
    assert.equal(Object.hasOwn(bySession.get(plainManager) ?? {}, "activeManager"), false);
    // A primary Manager presence without its bound live descriptor is not
    // reported active: fixture difficulty must not weaken the owner check.
    assert.equal(Object.hasOwn(bySession.get(unboundManager) ?? {}, "activeManager"), false);
    const allowed = new Set([
      "role",
      "sessionKind",
      "piSessionId",
      "claim",
      "build",
      "paneId",
      "tabId",
      "workspaceId",
      "name",
      "cwd",
      "repo",
      "branch",
      "workspaceLabel",
      "independentLead",
      "activeManager",
    ]);
    for (const peer of result.peers) {
      assert.deepEqual(Object.keys(peer.claim), ["id"]);
      for (const key of Object.keys(peer)) assert.equal(allowed.has(key), true, key);
    }
  } finally {
    managerAuthorityRelease?.();
    for (const claim of claims) claim.release();
    cleanup();
  }
});

test("probe preserves incompatible Managers and rejects their delivery before mutation", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-probe-scan-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  const managerId = id();
  const leadId = id();
  const staleId = id();
  const runtime = peerRuntime();
  const managerClaim = acquireProcessLock(peerLeadLockPath(peerRuntime(), managerId), {
    name: "probe Manager",
  });
  const leadClaim = acquireProcessLock(peerLeadLockPath(peerRuntime(), leadId), {
    name: "probe Lead",
  });
  const staleClaim = acquireProcessLock(peerLeadLockPath(peerRuntime(), staleId), {
    name: "stale probe Manager",
  });
  try {
    const build = HERDSMAN_BUILD;
    for (const [session, role, claim] of [
      [managerId, "manager", managerClaim],
      [leadId, "lead", leadClaim],
    ] as const)
      writePeerLeadRecord(peerRuntime(), {
        version: 2,
        build,
        role,
        instanceId: randomUUID(),
        sessionKind: "ordinary",
        piSessionId: session,
        paneId: `pane-${role}`,
        tabId: "tab",
        workspaceId: "workspace",
        socket,
        claim: claim.claim,
        updatedAt: Date.now(),
      });
    writePeerLeadRecord(peerRuntime(), {
      version: 2,
      build: { ...build, sha256: "a".repeat(64) },
      role: "manager",
      instanceId: randomUUID(),
      sessionKind: "ordinary",
      piSessionId: staleId,
      paneId: "pane-stale",
      expectedSessionPath: join(agentDir, "private-session.jsonl"),
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: staleClaim.claim,
      updatedAt: Date.now(),
    });
    const assignments = supervisionRuntime().assignments;
    mkdirSync(assignments, { recursive: true });
    mkdirSync(join(assignments, "unexpected"));
    const probe = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "bin/peer-bridge.ts", "probe"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          HERDR_SOCKET_PATH: socket,
        },
        encoding: "utf8",
      },
    );
    assert.equal(probe.status, 0, probe.stderr);
    const result = JSON.parse(probe.stdout);
    assert.equal(result.messagingProtocol, 1);
    assert.deepEqual(result.build, build);
    assert.equal(result.ordinaryLeadsComplete, false);
    for (const peer of result.peers) {
      assert.deepEqual(Object.keys(peer.claim), ["id"]);
      for (const key of ["instanceId", "expectedSessionPath", "socket"]) {
        assert.equal(Object.hasOwn(peer, key), false);
      }
    }
    assert.deepEqual(
      result.peers.map((peer: { piSessionId: string }) => peer.piSessionId).sort(),
      [managerId, staleId].sort(),
    );

    const messageId = id();
    const originSession = id();
    const leaseId = id();
    const delivery = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "bin/peer-bridge.ts", "accept"],
      {
        cwd: process.cwd(),
        env: { ...process.env, SSH_CONNECTION: "test-ssh-connection" },
        input: JSON.stringify({
          record: {
            version: 2,
            build,
            id: messageId,
            leaseId,
            kind: "peer_message",
            fromSessionId: originSession,
            toSessionId: staleId,
            leadSessionId: staleId,
            text: "incompatible peer delivery",
            peerSource: { role: "manager" },
            createdAt: Date.now(),
          },
          attachments: [],
          correspondence: {
            id: id(),
            capability: "c".repeat(64),
            originSession,
            originGeneration: leaseId,
            recipientSession: staleId,
            recipientGeneration: staleClaim.claim.id,
            acceptanceId: messageId,
            originDisplay: {
              name: "Test Manager",
              workspaceLabel: "test/main",
            },
            replies: [],
          },
          recipientClaimId: staleClaim.claim.id,
          expectedDataRoot: herdsmanDataRoot(),
        }),
        encoding: "utf8",
      },
    );
    assert.notEqual(delivery.status, 0);
    assert.match(delivery.stderr, /exact correspondence recipient is not live or authorized/);
    assert.equal(existsSync(join(runtime.root, "peer-acceptances")), false);
    assert.equal(existsSync(join(herdsmanDataRoot(), "runtime", "peer-correspondences")), false);
    assert.equal(existsSync(chiefMessagePath(runtime, staleId, messageId)), false);
    assert.equal(existsSync(join(runtime.root, "received-evidence")), false);
  } finally {
    managerClaim.release();
    leadClaim.release();
    staleClaim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("Lead correspondence commands reject a recipient transitioned to Manager", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-role-transition-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const recipient = id();
  const origin = id();
  const originGeneration = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), recipient), {
    name: "transitioned Manager",
  });
  try {
    const manager = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      role: "manager" as const,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: recipient,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(peerRuntime(), manager);
    const correspondence: PeerCorrespondence = {
      id: id(),
      capability: "d".repeat(64),
      role: "lead",
      originSession: origin,
      originGeneration,
      recipientSession: recipient,
      recipientGeneration: claim.claim.id,
      acceptanceId: id(),
      replies: [],
    };
    storePeerCorrespondence(correspondence);
    const payload = {
      id: correspondence.id,
      capability: correspondence.capability,
      originSession: origin,
      originGeneration,
      recipientSession: recipient,
      recipientGeneration: claim.claim.id,
      expectedDataRoot: herdsmanDataRoot(),
      previousOriginGeneration: originGeneration,
      newRecipientGeneration: claim.claim.id,
      replyId: id(),
    };
    for (const action of ["poll", "ack", "recover", "recover-recipient", "finalize"]) {
      const result = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "bin/peer-bridge.ts", action],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "test-ssh-connection",
          },
          input: `${JSON.stringify(payload)}\n`,
          encoding: "utf8",
        },
      );
      assert.notEqual(result.status, 0, action);
      assert.match(
        result.stderr,
        /exact correspondence recipient is not live or authorized/,
        action,
      );
    }
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("live replacement Manager cannot recover prior Manager correspondence", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-manager-replacement-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const originalSession = id();
  const replacementSession = id();
  const originSession = id();
  const originGeneration = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), replacementSession), {
    name: "replacement Manager",
  });
  try {
    writePeerLeadRecord(peerRuntime(), {
      version: 2,
      build: HERDSMAN_BUILD,
      role: "manager",
      instanceId: randomUUID(),
      sessionKind: "ordinary",
      piSessionId: replacementSession,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    });
    const correspondence: PeerCorrespondence = {
      id: id(),
      capability: "7".repeat(64),
      role: "manager",
      originSession,
      originGeneration,
      recipientSession: originalSession,
      recipientGeneration: id(),
      acceptanceId: id(),
      replies: [],
    };
    storePeerCorrespondence(correspondence);
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "bin/peer-bridge.ts", "recover-recipient"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          HERDR_SOCKET_PATH: socket,
          SSH_CONNECTION: "test-ssh-connection",
        },
        input: `${JSON.stringify({
          id: correspondence.id,
          capability: correspondence.capability,
          originSession,
          originGeneration,
          recipientSession: originalSession,
          recipientGeneration: correspondence.recipientGeneration,
          newRecipientGeneration: claim.claim.id,
          expectedDataRoot: herdsmanDataRoot(),
        })}\n`,
        encoding: "utf8",
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exact correspondence recipient is not live or authorized/);
    assert.equal(
      listPeerCorrespondences().find((item) => item.id === correspondence.id)?.recipientGeneration,
      correspondence.recipientGeneration,
    );
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("Lead ACK does not complete after assignment authority changes", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-ack-assignment-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const recipient = id();
  const origin = id();
  const generation = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), recipient), {
    name: "ordinary Lead ACK recipient",
  });
  try {
    const lead = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      role: "lead" as const,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: recipient,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(peerRuntime(), lead);
    const replyId = id();
    const correspondence: PeerCorrespondence = {
      id: id(),
      capability: "e".repeat(64),
      role: "lead",
      originSession: origin,
      originGeneration: generation,
      recipientSession: recipient,
      recipientGeneration: claim.claim.id,
      acceptanceId: id(),
      replies: [
        {
          id: replyId,
          digest: "f".repeat(64),
          text: "reply",
          createdAt: Date.now(),
          acknowledged: false,
        },
      ],
    };
    storePeerCorrespondence(correspondence);
    writeProjectAssignment(supervisionRuntime(), {
      version: 2,
      id: recipient,
      repoKey: "ack-race",
      branch: "assigned-before-ack",
      text: "authority changed after discovery",
    });
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "bin/peer-bridge.ts", "ack"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          PI_CODING_AGENT_DIR: agentDir,
          HERDR_SOCKET_PATH: socket,
          SSH_CONNECTION: "test-ssh-connection",
        },
        input: `${JSON.stringify({
          id: correspondence.id,
          capability: correspondence.capability,
          originSession: origin,
          originGeneration: generation,
          recipientSession: recipient,
          recipientGeneration: claim.claim.id,
          replyId,
          expectedDataRoot: herdsmanDataRoot(),
        })}\n`,
        encoding: "utf8",
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /exact correspondence recipient is not live or authorized/);
    assert.doesNotMatch(result.stdout, /"acknowledged":true/);
    assert.equal(
      listPeerCorrespondences().find((item) => item.id === correspondence.id)?.replies[0]
        ?.acknowledged,
      false,
    );
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("short writes complete before publication and accepted EEXIST race cleans temp", () => {
  const previousData = process.env.PI_CODING_AGENT_DIR;
  const previousSocket = process.env.HERDR_SOCKET_PATH;
  const previousConnection = process.env.SSH_CONNECTION;
  const agentDir = mkdtempSync(join(tmpdir(), "peer-bridge-publication-race-"));
  const socket = join(agentDir, "herdr.sock");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.HERDR_SOCKET_PATH = socket;
  process.env.SSH_CONNECTION = "test-ssh-connection";
  const sessionId = id();
  const originSession = id();
  const leaseId = id();
  const claim = acquireProcessLock(peerLeadLockPath(peerRuntime(), sessionId), {
    name: "test Manager peer presence",
  });
  try {
    const runtime = peerRuntime();
    const manager = {
      version: 2 as const,
      build: HERDSMAN_BUILD,
      role: "manager" as const,
      instanceId: randomUUID(),
      sessionKind: "ordinary" as const,
      piSessionId: sessionId,
      paneId: "pane",
      tabId: "tab",
      workspaceId: "workspace",
      socket,
      claim: claim.claim,
      updatedAt: Date.now(),
    };
    writePeerLeadRecord(runtime, manager);
    const makeTransfer = (text: string, role: "lead" | "manager" = "manager") => {
      const record = {
        version: 2 as const,
        build: manager.build,
        id: id(),
        leaseId,
        kind: "peer_message" as const,
        fromSessionId: originSession,
        toSessionId: sessionId,
        leadSessionId: sessionId,
        text,
        peerSource: role === "lead" ? { role, remoteOrdinary: true as const } : { role },
        recipientRole: role,
        createdAt: Date.now(),
      };
      return {
        record,
        attachments: [],
        correspondence: {
          id: id(),
          capability: "c".repeat(64),
          originSession,
          originGeneration: leaseId,
          recipientSession: sessionId,
          recipientGeneration: manager.claim.id,
          acceptanceId: record.id,
          replies: [],
          ...(role === "lead" ? { role } : {}),
        },
        recipientClaimId: manager.claim.id,
        expectedDataRoot: herdsmanDataRoot(),
      };
    };
    const run = (transfer: ReturnType<typeof makeTransfer>, support?: string) =>
      spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          ...(support ? [`--import=${support}`] : []),
          "bin/peer-bridge.ts",
          "accept",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: agentDir,
            HERDR_SOCKET_PATH: socket,
            SSH_CONNECTION: "test-ssh-connection",
          },
          input: `${JSON.stringify(transfer)}\n`,
          encoding: "utf8",
        },
      );
    const markerPath = (transfer: ReturnType<typeof makeTransfer>) =>
      join(
        runtime.root,
        "peer-acceptances",
        `${createHash("sha256").update(`${originSession}\0${transfer.record.id}`).digest("hex")}.json`,
      );
    const configUrl = new URL("../extension/config.ts", import.meta.url);
    const seamUrl = new URL("./peer-bridge-fault-seam.ts", import.meta.url);
    const disableDuringPublish = `
      import { updateConfig } from ${JSON.stringify(configUrl.href)};
      import { setPendingMarkerPublishHookForTests } from ${JSON.stringify(seamUrl.href)};
      setPendingMarkerPublishHookForTests(() => updateConfig("peerFederationEnabled", false));
    `;
    const blocked = makeTransfer("disabled before durable publication");
    const denial = run(blocked, `data:text/javascript,${encodeURIComponent(disableDuringPublish)}`);
    assert.equal(denial.status, 1, denial.stderr);
    assert.equal(denial.stderr.trim(), "Peer federation is disabled");
    assert.deepEqual(readdirSync(join(runtime.root, "peer-acceptances")), []);
    assert.equal(existsSync(chiefMessagePath(runtime, sessionId, blocked.record.id)), false);
    updateConfig("peerFederationEnabled", true);

    const shortWrite = makeTransfer("all bytes before publication");
    const shortWriteResult = run(shortWrite, "./bin/peer-bridge-short-write.test-support.mjs");
    assert.equal(shortWriteResult.error, undefined, shortWriteResult.stderr);
    assert.equal(JSON.parse(readFileSync(markerPath(shortWrite), "utf8")).status, "pending");
    assert.deepEqual(JSON.parse(readFileSync(markerPath(shortWrite), "utf8")).transfer, shortWrite);
    assert.deepEqual(readdirSync(join(runtime.root, "peer-acceptances")), [
      `${createHash("sha256").update(`${originSession}\0${shortWrite.record.id}`).digest("hex")}.json`,
    ]);

    const raced = makeTransfer("accepted marker race");
    const raceResult = run(raced, "./bin/peer-bridge-eexist.test-support.mjs");
    assert.equal(raceResult.status, 0, raceResult.stderr);
    assert.deepEqual(JSON.parse(raceResult.stdout), {
      accepted: true,
      id: raced.record.id,
    });
    assert.equal(JSON.parse(readFileSync(markerPath(raced), "utf8")).status, "accepted");
    assert.deepEqual(
      readdirSync(join(runtime.root, "peer-acceptances")).sort(),
      [basename(markerPath(shortWrite)), basename(markerPath(raced))].sort(),
    );

    const disableAfterPending = `
      import { updateConfig } from ${JSON.stringify(configUrl.href)};
      import { setPeerAcceptanceFaultHookForTests } from ${JSON.stringify(seamUrl.href)};
      setPeerAcceptanceFaultHookForTests((cut) => {
        if (cut === "pending-marker-durable") updateConfig("peerFederationEnabled", false);
      });
    `;
    for (const role of ["manager", "lead"] as const) {
      writePeerLeadRecord(runtime, { ...manager, role });
      const transfer = makeTransfer("disable between pending marker and inbox", role);
      const denied = run(
        transfer,
        `data:text/javascript,${encodeURIComponent(disableAfterPending)}`,
      );
      assert.equal(denied.status, 1, denied.stderr);
      assert.equal(denied.stderr.trim(), "Peer federation is disabled");
      const marker = markerPath(transfer);
      assert.equal(JSON.parse(readFileSync(marker, "utf8")).status, "pending");
      const inbox = chiefMessagePath(runtime, sessionId, transfer.record.id);
      assert.equal(existsSync(inbox), false);
      assert.equal(
        listPeerCorrespondences().some((item) => item.id === transfer.correspondence.id),
        false,
      );
      updateConfig("peerFederationEnabled", true);
      const status = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "bin/peer-bridge.ts", "status"],
        {
          input: JSON.stringify({
            id: transfer.record.id,
            originSession,
            recipientSession: sessionId,
            digest: peerPayloadDigest({
              record: transfer.record,
              attachments: transfer.attachments,
            }),
            expectedDataRoot: herdsmanDataRoot(),
          }),
          encoding: "utf8",
        },
      );
      assert.equal(status.status, 0, status.stderr);
      assert.equal(JSON.parse(status.stdout).status, "accepted");
      assert.deepEqual(readCoordinationMessage(inbox), transfer.record);
    }
  } finally {
    claim.release();
    if (previousData === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousData;
    if (previousSocket === undefined) delete process.env.HERDR_SOCKET_PATH;
    else process.env.HERDR_SOCKET_PATH = previousSocket;
    if (previousConnection === undefined) delete process.env.SSH_CONNECTION;
    else process.env.SSH_CONNECTION = previousConnection;
    rmSync(agentDir, { recursive: true, force: true });
  }
});
