# Collecting a stall attention trace

This opt-in captures metadata for one exact owner Pi session and its direct
managed Agents. Use it for a targeted investigation, not continuous monitoring.
Only enable it with a trusted, private Pi data root and parent directories on a
healthy local filesystem. The trace directory must not be a symlink and must
be owner-only on Unix. Writes are synchronous; a blocked filesystem can delay
the runtime even though write errors are handled.

1. Save the owner's exact Pi session ID before the run. Start or resume that
   session with the diagnostic build and with
   `PI_HERDSMAN_ATTENTION_TRACE_OWNER` set to that ID in the owner's Pi process
   environment. Setting it in an unrelated shell or on an already-running Pi
   process does not enable that process. Use the same build for owner and Agent.
   The native launch passes the selector to newly launched direct Agents; it
   does not retrofit Agents already running.
2. While the affected session is stalled, use a separate shell on the same host
   to read or copy files from the emitting Pi processes' Herdsman data root:
   `attention-traces/<owner-session-id>-<pid>-<nonce>.jsonl` beneath
   `PI_CODING_AGENT_DIR/pi-herdsman` (default: `~/.pi/agent/pi-herdsman`).
   If processes use different Pi agent directories, check each one. The files are
   written incrementally; no shutdown, responsive model, or terminal capture
   is needed. A copy made during a write can end with an incomplete line.
3. Keep the owner and affected Agent files together privately. Correlate by
   `ownerSessionId`, `runId`, and `assignmentId`. An attention `attemptId` matches
   `attentionAttemptId` in the owner receipt; an interrupt `attemptId` is the
   interrupt request ID. A submission return does not prove receipt; accepted
   does not prove settlement; continued is separate from marker cleanup.
   Timestamps are wall-clock epoch milliseconds, not a global event sequence.
4. Disable by omitting the selector on the next launch. Files are not removed
   automatically; remove the private copies and originals under the applicable
   incident retention policy after the emitting processes exit.

Each process writes at most 768 lines and 384 KiB. Activity and ordinary scan
observations each have 128 slots, sampled at most once per 30 seconds per
assignment and outcome (also per assistant phase for activity). The other 256
slots are for eligibility and delivery/interrupt boundaries. Stale
attention deliveries are traced; condition, assignment, activity timestamp,
and phase identify the native episode. A non-stale send is traced only when
it triggers a batch containing stale attention. The trigger attempt ID links
its send outcomes to stale send and receipt records. Unchanged receipt observations are
coalesced. Up to 128 owner scans record a start and outcome under the same
process-local scan ID. Owner-level records do not infer missing Agent IDs, and
mailbox issues indicate unreadable observations, not verified ownership.
Once a quota is
full that class stops recording for the process. A write failure disables
capture in that process; an absent event or file does not prove runtime inactivity.
Files contain exact IDs, enum outcomes, timestamps, and flags, not prompts,
transcripts, terminal output, or error text. Exact IDs are still private
incident evidence; review outgoing material before sharing it.
