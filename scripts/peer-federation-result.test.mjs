import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { decide } from "./smoke-faux.mjs";
import {
  assertOrdinaryLeadSendAcceptance,
  assertPeerInListPeersResult,
  classifyCurrentSendEvidence,
  currentSendDiagnostics,
  currentSendDiscoveryMatched,
  isLiveCorrespondenceRecipient,
  matchedUnboundTargetRejection,
  managedLeadRejectionSummary,
  matchedDelegateResult,
  parseDelegateResult,
  ordinaryLeadDeliveryReady,
} from "./peer-federation-result.mjs";

test("federated Manager A recognizes provider-context peer replies and completes", () => {
  const answer = decide("federated-peer-a", {
    messages: [
      { role: "user", content: "PEER_E2E_A_SINGLE_SEND" },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "list-peers",
            name: "list_peers",
            arguments: {},
          },
        ],
      },
      {
        role: "toolResult",
        toolName: "list_peers",
        toolCallId: "list-peers",
        content: JSON.stringify({
          peers: [{ machine: "peer", target: "manager:abcdefghjk" }],
        }),
        isError: false,
      },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "send-request",
            name: "message_peer",
            arguments: {
              target: "manager:abcdefghjk",
              message: "PEER_E2E_SINGLE_REQUEST",
            },
          },
        ],
      },
      {
        role: "toolResult",
        toolName: "message_peer",
        toolCallId: "send-request",
        content: "queued",
        isError: false,
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Peer message from manager:abcdefghjk: PEER_E2E_SINGLE_REPLY",
          },
        ],
      },
    ],
  });

  assert.ok(
    answer.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_A_SINGLE_REPLIED"),
    ),
  );
});

test("federated Manager B replies to a Lead-origin provider-context request", () => {
  const inbound = {
    role: "user",
    content: [
      {
        type: "text",
        text: "Peer message from lead:abcdefghjk: PEER_E2E_SINGLE_REQUEST",
      },
    ],
  };
  const initial = decide("federated-peer-b", { messages: [inbound] });
  const replyCall = initial.content?.find((part) => part.type === "toolCall");
  assert.equal(replyCall?.name, "message_peer");
  assert.deepEqual(replyCall?.arguments, {
    target: "lead:abcdefghjk",
    message: "PEER_E2E_SINGLE_REPLY",
  });
  const completed = decide("federated-peer-b", {
    messages: [
      inbound,
      { role: "assistant", content: [replyCall] },
      {
        role: "toolResult",
        toolName: "message_peer",
        toolCallId: replyCall.id,
        content: "queued",
        isError: false,
      },
    ],
  });
  assert.ok(
    completed.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_B_SINGLE_REPLIED"),
    ),
  );
});

test("ordinary Lead send acceptance requires one fresh discovery, one send, and its exact receipt", () => {
  const diagnostics = {
    freshListPeersCalls: 1,
    freshDiscoveryMatched: true,
    messagePeerCalls: 1,
    messagePeerOutcome: "success",
    durableQueueReceipt: true,
  };
  assert.doesNotThrow(() => assertOrdinaryLeadSendAcceptance(diagnostics));
  for (const [field, value] of Object.entries({
    freshListPeersCalls: 0,
    freshDiscoveryMatched: false,
    messagePeerCalls: 2,
    messagePeerOutcome: "unknown",
    durableQueueReceipt: false,
  }))
    assert.throws(
      () => assertOrdinaryLeadSendAcceptance({ ...diagnostics, [field]: value }),
      new RegExp(field),
    );
});

test("send-turn discovery requires exactly one correlated result containing the peer", () => {
  const calls = new Map([["list-call", {}]]);
  const results = new Map([["list-call", { details: { peers: [{ target: "expected-peer" }] } }]]);
  assert.equal(
    currentSendDiscoveryMatched(calls, results, new Map([["list-call", 1]]), "expected-peer"),
    true,
  );
  assert.equal(currentSendDiscoveryMatched(calls, results, new Map(), "expected-peer"), false);
  assert.equal(
    currentSendDiscoveryMatched(calls, results, new Map([["list-call", 2]]), "expected-peer"),
    false,
  );
  assert.equal(
    currentSendDiscoveryMatched(calls, results, new Map([["list-call", 1]]), "other-peer"),
    false,
  );
});

test("parent reconstruction classifies bounded expected-peer and receipt evidence", () => {
  const evidence = {
    freshListPeersCalls: 1,
    freshListCallIds: ["list-call"],
    freshListResults: [
      {
        toolCallId: "list-call",
        resultCount: 1,
        expectedPeerMatched: true,
      },
    ],
    messagePeerCalls: 1,
    sendCallIds: ["send-call"],
    sendResults: [
      {
        toolCallId: "send-call",
        resultCount: 1,
        isError: false,
        queued: true,
        receiptId: "receipt-1",
      },
    ],
  };
  const serializedEvidence = JSON.stringify({
    sendEvidence: evidence,
    receipt: { id: "receipt-1" },
  });
  assert.doesNotMatch(serializedEvidence, /expected-peer|fromSessionId|remoteSessionId/u);
  const diagnostics = classifyCurrentSendEvidence(evidence, "expected-peer", {
    id: "receipt-1",
  });
  assert.deepEqual(diagnostics, {
    freshListPeersCalls: 1,
    freshDiscoveryMatched: true,
    messagePeerCalls: 1,
    messagePeerOutcome: "success",
    authorizationReason: "unknown",
    durableQueueReceipt: true,
  });
  for (const invalidEvidence of [
    {
      ...evidence,
      freshListCallIds: ["x".repeat(129)],
      freshListResults: [],
    },
    {
      ...evidence,
      freshListResults: [
        {
          toolCallId: "x".repeat(129),
          resultCount: 1,
          expectedPeerMatched: true,
        },
      ],
    },
  ])
    assert.equal(
      classifyCurrentSendEvidence(invalidEvidence, "expected-peer", {
        id: "receipt-1",
      }).freshDiscoveryMatched,
      false,
    );
  assert.equal(classifyCurrentSendEvidence(null, "expected-peer", null).durableQueueReceipt, false);
});

test("embedded reader returns only bounded delivery and binding projections", () => {
  const smokeSource = readFileSync(new URL("./peer-federation-smoke.mjs", import.meta.url), "utf8");
  const readerPattern =
    /const readOrdinaryLeadSession = \([\s\S]*?\r?\n  \};\r?\n  const readBDecisionDiagnostics/u;
  for (const source of [smokeSource, smokeSource.replace(/\r?\n/gu, "\r\n")])
    assert.ok(source.match(readerPattern), "reader wrapper exists");
  const readerWrapper = smokeSource.match(readerPattern)?.[0];
  assert.ok(readerWrapper, "reader wrapper exists");
  assert.match(readerWrapper, /const output = exec\([\s\S]*?herdrEnv\(side\)/u);
  assert.match(
    smokeSource,
    /const herdrEnv = \(side\) => \[[\s\S]*?`PI_CODING_AGENT_DIR=\$\{fixturePath\(side\)\}\/\.pi\/agent`/u,
  );
  const embeddedSource = smokeSource.match(/const script = `([\s\S]*?)`;/u)?.[1];
  assert.ok(embeddedSource, "embedded reader script exists");
  const embeddedScript = runInNewContext(`\`${embeddedSource}\``);
  const artifact = "EXPECTED_ARTIFACT_CONTENT\nsecond line";
  const messageId = "message-1";
  const ref = "result:source#1";
  const canonicalRef = "result:canonical";
  const fingerprint = (value) => createHash("sha256").update(value).digest("hex");
  const tempDir = mkdtempSync(join(tmpdir(), "peer-reader-test-"));
  try {
    const transcript = join(tempDir, "session.jsonl");
    const agentDir = join(tempDir, "agent");
    const artifactPath = join(
      agentDir,
      "pi-herdsman",
      "results",
      canonicalRef.slice("result:".length),
    );
    mkdirSync(join(agentDir, "pi-herdsman", "results"), { recursive: true });
    writeFileSync(artifactPath, artifact);
    writeFileSync(
      transcript,
      [
        {
          type: "custom_message",
          customType: "pi-herdsman-peer_message",
          details: {
            id: messageId,
            toSessionId: "private-session-id",
            privateDetail: "raw-details-must-not-cross",
          },
          content: artifact,
        },
        {
          type: "custom",
          customType: "pi-herdsman-result-ref",
          data: {
            ref,
            canonicalRef,
            privateDetail: "raw-binding-details-must-not-cross",
          },
        },
        {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "PEER_E2E_A_LEAD_SEND ref" }],
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", name: "message_peer", id: "send-call" }],
          },
        },
        {
          type: "message",
          message: {
            role: "toolResult",
            toolName: "message_peer",
            toolCallId: "send-call",
            details: { queued: true, id: "" },
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        embeddedScript,
        transcript,
        "recipient",
        messageId,
        ref,
        fingerprint("expected-peer-session"),
        fingerprint("private-session-id"),
        canonicalRef,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.delivered, {
      type: "custom_message",
      customType: "pi-herdsman-peer_message",
      details: { id: messageId },
    });
    assert.equal(output.matchingDeliveryCount, 1);
    assert.equal(output.correctRecipient, true);
    assert.equal(output.artifactIncluded, true);
    assert.equal(output.bindingPresent, true);
    assert.equal(output.bindingMatches, true);
    assert.doesNotMatch(
      result.stdout,
      /EXPECTED_ARTIFACT_CONTENT|private-session-id|expected-peer-session|privateDetail|raw-details|raw-binding-details|canonicalRef|toSessionId/u,
    );
    const sendResult = spawnSync(
      process.execPath,
      [
        "-e",
        embeddedScript,
        transcript,
        "send",
        "",
        "",
        fingerprint("expected-peer-session"),
        "",
        "",
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
      },
    );
    assert.equal(sendResult.status, 0, sendResult.stderr);
    const sendOutput = JSON.parse(sendResult.stdout);
    assert.equal(sendOutput.receipt, null);
    assert.equal(
      classifyCurrentSendEvidence(
        sendOutput.sendEvidence,
        "expected-peer-session",
        sendOutput.receipt,
      ).durableQueueReceipt,
      false,
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("current send diagnostics keep authorization and receipt tied to one exact result", () => {
  const earlierError = {
    isError: true,
    content: [{ type: "text", text: "denied [route_ambiguous]" }],
  };
  const laterSuccess = {
    isError: false,
    details: { queued: true, id: "receipt-2" },
  };
  const multipleCalls = new Map([
    ["call-1", {}],
    ["call-2", {}],
  ]);
  const multipleResults = new Map([
    ["call-1", earlierError],
    ["call-2", laterSuccess],
  ]);
  const counts = new Map([
    ["call-1", 1],
    ["call-2", 1],
  ]);
  assert.deepEqual(
    currentSendDiagnostics(multipleCalls, multipleResults, counts, {
      id: "receipt-2",
    }),
    {
      messagePeerOutcome: "unknown",
      authorizationReason: "unknown",
      durableQueueReceipt: false,
    },
  );

  const call = new Map([["call-2", {}]]);
  assert.deepEqual(currentSendDiagnostics(call, multipleResults, counts, { id: "receipt-2" }), {
    messagePeerOutcome: "success",
    authorizationReason: "unknown",
    durableQueueReceipt: true,
  });
  assert.equal(
    currentSendDiagnostics(call, multipleResults, counts, {
      id: "other-receipt",
    }).durableQueueReceipt,
    false,
  );
  assert.equal(
    currentSendDiagnostics(
      call,
      new Map([["call-2", { isError: false, details: { queued: true, id: "" } }]]),
      counts,
      { id: "" },
    ).durableQueueReceipt,
    false,
  );
  assert.equal(
    currentSendDiagnostics(call, multipleResults, new Map([["call-2", 2]]), {
      id: "receipt-2",
    }).messagePeerOutcome,
    "unknown",
  );
  assert.equal(
    currentSendDiagnostics(new Map([["call-1", {}]]), multipleResults, counts, null)
      .authorizationReason,
    "route_ambiguous",
  );
});

test("ordinary Lead delivery wait does not accept an initially empty inbox", () => {
  const messageId = "expected-message";
  const delivered = {
    type: "custom_message",
    customType: "pi-herdsman-peer_message",
    details: { id: messageId },
  };
  assert.equal(ordinaryLeadDeliveryReady([], messageId, ""), false);
  assert.equal(ordinaryLeadDeliveryReady([delivered], messageId, ""), true);
  assert.equal(ordinaryLeadDeliveryReady([delivered, delivered], messageId, ""), false);
  assert.equal(ordinaryLeadDeliveryReady([delivered], messageId, "pending"), false);
});

test("live correspondence recipient matches role, session, generation, and Lead eligibility", () => {
  const correspondence = {
    recipientSession: "recipient",
    recipientGeneration: "generation",
  };
  const manager = {
    peers: [
      {
        role: "manager",
        piSessionId: "recipient",
        claim: { id: "generation" },
      },
    ],
  };
  assert.equal(isLiveCorrespondenceRecipient(manager, correspondence), true);

  const lead = {
    ordinaryLeadsComplete: true,
    peers: [
      {
        role: "lead",
        sessionKind: "ordinary",
        piSessionId: "recipient",
        claim: { id: "generation" },
      },
    ],
  };
  assert.equal(isLiveCorrespondenceRecipient(lead, { ...correspondence, role: "lead" }), true);
  assert.equal(
    isLiveCorrespondenceRecipient(
      { ...lead, ordinaryLeadsComplete: false },
      { ...correspondence, role: "lead" },
    ),
    false,
  );
  assert.equal(
    isLiveCorrespondenceRecipient(
      { ...lead, peers: [{ ...lead.peers[0], piSessionId: "other" }] },
      { ...correspondence, role: "lead" },
    ),
    false,
  );
  assert.equal(
    isLiveCorrespondenceRecipient(
      { ...lead, peers: [{ ...lead.peers[0], claim: { id: "other" } }] },
      { ...correspondence, role: "lead" },
    ),
    false,
  );
});

test("unbound target rejection requires exact nested call and correlated error result", () => {
  const call = {
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          name: "message_peer",
          id: "peer-call",
          arguments: { target: "lead:0123456789" },
        },
      ],
    },
  };
  const result = {
    type: "message",
    message: {
      role: "toolResult",
      toolName: "message_peer",
      toolCallId: "peer-call",
      isError: true,
      content: [
        {
          type: "text",
          text: "Unknown coordinator target; rediscover it",
        },
      ],
    },
  };
  assert.equal(
    matchedUnboundTargetRejection([call, result], "lead:0123456789").text,
    "Unknown coordinator target; rediscover it",
  );
  assert.deepEqual(managedLeadRejectionSummary([call, result], "lead:0123456789"), {
    exactTargetCalls: 1,
    matchingToolResults: 1,
    outcome: "expected_rejection",
  });
  assert.deepEqual(managedLeadRejectionSummary([call], "lead:0123456789"), {
    exactTargetCalls: 1,
    matchingToolResults: 0,
    outcome: "missing_result",
  });
  assert.deepEqual(
    managedLeadRejectionSummary(
      [call, { ...result, message: { ...result.message, isError: false } }],
      "lead:0123456789",
    ),
    {
      exactTargetCalls: 1,
      matchingToolResults: 1,
      outcome: "non_error_result",
    },
  );
  assert.deepEqual(managedLeadRejectionSummary([call, result], "lead:9876543210"), {
    exactTargetCalls: 0,
    matchingToolResults: 0,
    outcome: "missing_call",
  });
  assert.throws(() => matchedUnboundTargetRejection([call, result], "lead:9876543210"));
  assert.throws(() => matchedUnboundTargetRejection([call], "lead:0123456789"));
  const unexpectedText =
    "unexpected secret-session /private/path target=lead:0123456789 tool-args=private";
  const unexpectedResult = {
    ...result,
    message: {
      ...result.message,
      content: [{ type: "text", text: unexpectedText }],
    },
  };
  let error;
  assert.throws(
    () => matchedUnboundTargetRejection([call, unexpectedResult], "lead:0123456789"),
    (caught) => {
      error = caught;
      return true;
    },
  );
  assert.match(
    error.message,
    /outcome=wrong_rejection; exactTargetCalls=1; matchingToolResults=1/u,
  );
  assert.doesNotMatch(error.message, /unexpected secret-session|private|lead:/u);
  const summary = managedLeadRejectionSummary([call, unexpectedResult], "lead:0123456789");
  assert.deepEqual(summary, {
    exactTargetCalls: 1,
    matchingToolResults: 1,
    outcome: "wrong_rejection",
  });
  assert.doesNotMatch(JSON.stringify(summary), /unexpected|private|lead:/u);
});

test("delegate_work error text is surfaced before JSON parsing", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "delegate_work", id: "call-exact" }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "delegate_work",
        toolCallId: "call-exact",
        isError: true,
        content: [
          {
            type: "text",
            text: "Lead started but its exact Pi session identity did not materialize",
          },
        ],
      },
    },
  ];
  const { toolCallId, message } = matchedDelegateResult(entries);
  assert.equal(toolCallId, "call-exact");
  assert.throws(
    () => parseDelegateResult(message),
    (error) =>
      error.message === "Lead started but its exact Pi session identity did not materialize" &&
      !(error instanceof SyntaxError),
  );
});

test("list_peers discovery requires the exact result to contain the peer", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "remote-session" },
          { type: "toolCall", name: "list_peers", id: "list-exact" },
        ],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "list_peers",
        toolCallId: "list-exact",
        details: { peers: [{ piSessionId: "another-session" }] },
      },
    },
  ];
  assert.throws(
    () => assertPeerInListPeersResult(entries, "remote-session"),
    /exact list_peers result omitted/u,
  );
});

test("list_peers accepts the exact public peer target in its correlated result", () => {
  const entries = [
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "list_peers", id: "list-exact" }],
      },
    },
    {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "list_peers",
        toolCallId: "list-exact",
        details: { peers: [{ target: "lead:0123456789" }] },
      },
    },
  ];
  assert.doesNotThrow(() => assertPeerInListPeersResult(entries, "lead:0123456789"));
  assert.throws(
    () => assertPeerInListPeersResult(entries, "lead:9876543210"),
    /exact list_peers result omitted/u,
  );
});

test("federated Manager A replies to an independent Lead-origin mixed request", () => {
  const inbound = {
    role: "user",
    content: [
      {
        type: "text",
        text: "Peer message from lead:abcdefghjk: PEER_E2E_MIXED_LEAD_REQUEST",
      },
    ],
  };
  const initial = decide("federated-peer-a", { messages: [inbound] });
  const replyCall = initial.content?.find((part) => part.type === "toolCall");
  assert.equal(replyCall?.name, "message_peer");
  assert.deepEqual(replyCall?.arguments, {
    target: "lead:abcdefghjk",
    message: "PEER_E2E_MIXED_LEAD_REPLY",
  });
  const completed = decide("federated-peer-a", {
    messages: [
      inbound,
      { role: "assistant", content: [replyCall] },
      {
        role: "toolResult",
        toolName: "message_peer",
        toolCallId: replyCall.id,
        content: "queued",
        isError: false,
      },
    ],
  });
  assert.ok(
    completed.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_A_MIXED_REPLIED"),
    ),
  );
});

test("federated ordinary Lead B initiates to a Manager and completes on its reply", () => {
  const prompt = {
    role: "user",
    content: "PEER_E2E_B_MIXED_SEND expectedTarget=manager:abcdefghjk",
  };
  const listed = decide("federated-peer-b", { messages: [prompt] });
  const listCall = listed.content?.find((part) => part.type === "toolCall");
  assert.equal(listCall?.name, "list_peers");
  const withList = [
    prompt,
    { role: "assistant", content: [listCall] },
    {
      role: "toolResult",
      toolName: "list_peers",
      toolCallId: listCall.id,
      content: JSON.stringify({
        peers: [{ machine: "peer-a", target: "manager:abcdefghjk" }],
      }),
      isError: false,
    },
  ];
  const sending = decide("federated-peer-b", { messages: withList });
  const sendCall = sending.content?.find((part) => part.type === "toolCall");
  assert.equal(sendCall?.name, "message_peer");
  assert.deepEqual(sendCall?.arguments, {
    target: "manager:abcdefghjk",
    message: "PEER_E2E_MIXED_LEAD_REQUEST",
  });
  const sent = decide("federated-peer-b", {
    messages: [
      ...withList,
      { role: "assistant", content: [sendCall] },
      {
        role: "toolResult",
        toolName: "message_peer",
        toolCallId: sendCall.id,
        content: "queued",
        isError: false,
      },
    ],
  });
  assert.ok(
    sent.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_B_MIXED_SENT"),
    ),
  );
  const replied = decide("federated-peer-b", {
    messages: [
      ...withList,
      { role: "assistant", content: [sendCall] },
      {
        role: "toolResult",
        toolName: "message_peer",
        toolCallId: sendCall.id,
        content: "queued",
        isError: false,
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Peer message from manager:abcdefghjk: PEER_E2E_MIXED_LEAD_REPLY",
          },
        ],
      },
    ],
  });
  assert.ok(
    replied.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_B_MIXED_REPLY_RECEIVED"),
    ),
  );
});

test("federated Lead B gates after listing on revocation and requires the send to fail", () => {
  const prompt = {
    role: "user",
    content: "PEER_E2E_B_MIXED_REVOKE_SEND expectedTarget=manager:abcdefghjk",
  };
  const listed = decide("federated-peer-b", { messages: [prompt] });
  const listCall = listed.content?.find((part) => part.type === "toolCall");
  assert.equal(listCall?.name, "list_peers");
  const withList = [
    prompt,
    { role: "assistant", content: [listCall] },
    {
      role: "toolResult",
      toolName: "list_peers",
      toolCallId: listCall.id,
      content: JSON.stringify({
        peers: [{ machine: "peer-a", target: "manager:abcdefghjk" }],
      }),
      isError: false,
    },
  ];
  const gating = decide("federated-peer-b", { messages: withList });
  const gateCall = gating.content?.find((part) => part.type === "toolCall");
  assert.equal(gateCall?.name, "bash");
  assert.match(gateCall.arguments.command, /peer-mixed-revoke/u);
  assert.match(gateCall.arguments.command, /ready/u);
  assert.match(gateCall.arguments.command, /release/u);
  const withGate = [
    ...withList,
    { role: "assistant", content: [gateCall] },
    {
      role: "toolResult",
      toolName: "bash",
      toolCallId: gateCall.id,
      content: "released",
      isError: false,
    },
  ];
  const sending = decide("federated-peer-b", { messages: withGate });
  const sendCall = sending.content?.find((part) => part.type === "toolCall");
  assert.equal(sendCall?.name, "message_peer");
  assert.deepEqual(sendCall?.arguments, {
    target: "manager:abcdefghjk",
    message: "PEER_E2E_MIXED_REVOKE_REQUEST",
  });
  const withSend = (isError, content) => [
    ...withGate,
    { role: "assistant", content: [sendCall] },
    {
      role: "toolResult",
      toolName: "message_peer",
      toolCallId: sendCall.id,
      content,
      isError,
    },
  ];
  const rejected = decide("federated-peer-b", { messages: withSend(true, "federation disabled") });
  assert.ok(
    rejected.content?.some(
      (part) => part.type === "text" && part.text?.includes("PEER_E2E_B_MIXED_REVOKE_REJECTED"),
    ),
  );
  assert.throws(
    () => decide("federated-peer-b", { messages: withSend(false, "queued") }),
    /unexpectedly succeeded/u,
  );
});

test("mixed revoke gate is created by the fixture user and direction 2 needs no return correspondence", () => {
  const smokeSource = readFileSync(new URL("./peer-federation-smoke.mjs", import.meta.url), "utf8");
  assert.match(smokeSource, /revokeGate[\s\S]{0,200}--user", "herdsman", \.\.\.herdrEnv\("b"\)/u);
  assert.doesNotMatch(smokeSource, /findCorrespondence\("a", mixedLeadRequest\.id/u);
  assert.match(smokeSource, /correlatedReceipt: true/u);
});
