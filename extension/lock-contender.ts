import { deepEqual, equal, throws } from "node:assert/strict";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { join } from "node:path";
import { acquireSessionActivationLock, ProcessLockOccupiedError } from "./lock.ts";

const session = process.argv[2]!;
const profile = process.env.PI_CODING_AGENT_DIR!;
equal(tmpdir(), join(profile, "other-tmp"));
equal(session, join(profile, "session.jsonl"));
throws(() => acquireSessionActivationLock(session, true), ProcessLockOccupiedError);
acquireSessionActivationLock(join(profile, "other.jsonl"), true).release();
const released = once(process, "message");
process.send!("occupied");
deepEqual(await released, ["released", undefined]);
acquireSessionActivationLock(session, true).release();
