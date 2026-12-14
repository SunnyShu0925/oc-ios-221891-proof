#!/usr/bin/env node
// Scripted OpenAI Responses provider for the iOS streaming-reveal proof
// (issue 221891 / PR 222034).
//
// Both build arms (before/after) are driven by this same file, so the transcript
// text and the token arrival cadence are byte-identical in the two recordings.
// The scenario is selected by a marker in the user's prompt.
//
// Cadence design (matches the issue's reproduction recipe):
//   - Preamble text streams word by word (55 ms), so it is fully settled before
//     the critical update lands.
//   - The critical update is a SINGLE SSE delta carrying a long bullet tail
//     (~24 words) plus short rows plus a heading. The reveal clock paces words
//     at 40 ms with at most 24 fading words, so on the BEFORE build the long
//     bullet keeps a ~1 s fade backlog while the short rows and the heading
//     become readable within ~100 ms: later content readable, earlier words
//     still faint. On the AFTER build only the growing end fades.
//   - GET /proof-state exposes per-scenario timestamps (epoch ms) so the driver
//     can capture stills inside the exact contrast window.
//
// Usage: node ios-streaming-proof-mock.mjs [--port 44180] [--word-delay-ms 55]

import { createServer } from "node:http";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const port = Number(flag("port", "44180"));
const wordDelayMs = Number(flag("word-delay-ms", "55"));

// Word-by-word tokens that keep the original whitespace, including any trailing
// newlines, so the app renders exactly the same Markdown structure it would get
// from a real provider.
function tokensOf(text) {
  return text.match(/\s*\S+|\s+$/gu) ?? [];
}

const SETTLED = (n) => `PROOF-SETTLED-${n}`;

// Scenario 1: one update carrying a long bullet tail, two short bullets and a
// following heading. When the heading lands, both earlier bullets must already
// be fully readable (after build); on the before build the long bullet tail is
// still fading while the heading is legible.
const S1_PREAMBLE = [
  "Here is the change summary for this build.\n\n",
  "- The streaming transcript keeps every completed block fully opaque while the rest of the reply is still arriving, ",
];
const S1_BURST =
  "because the reveal window is scoped to the final paragraph of the last item instead of the whole trailing segment of the message.\n" +
  "- Shorter item.\n" +
  "- Third item, also complete.\n\n" +
  "## Rollout notes\n" +
  "The heading you just saw appears only after all three bullets had finished streaming.\n";
const S1_TAIL = [
  "Every bullet above stayed fully readable at that moment; nothing flickered back to a dim state.\n",
  `${SETTLED(1)}\n`,
];

// Scenario 2: nested list whose deepest branch is the growing tail. Burst A
// appends a long tail to the deepest row AND a new short sibling row: on the
// before build the deepest tail keeps fading while the new row is readable; on
// the after build only the new growing row fades. Burst B then lands a heading
// after the list: before keeps per-item streaming bodies, after goes static.
const S2_PREAMBLE = [
  "Nested case:\n\n",
  "- Top level item, already complete.\n",
  "  - Nested item, already complete.\n",
  "    - Deeper item, already complete.\n",
  "      - Deepest item, which keeps receiving ",
];
const S2_BURST_A =
  "more words so that only this growing tail is allowed to fade while each ancestor row stays fully readable the entire time it streams.\n" +
  "      - New deepest sibling row.\n";
// The reveal catch-up caps a single-burst fade at ~0.4 s (maximumCatchUpDuration
// in ChatStreamingReveal.swift), so the hold must stay well under that: burst B
// (the heading) has to land while the before build is still fading the tail.
const S2_HOLD_MS = 150;
const S2_BURST_B =
  "\n## Nested rollout\n" +
  "Only the growing tail may fade; every ancestor row stays fully readable.\n";
const S2_TAIL = [`${SETTLED(2)}\n`];

// Scenario 3: a visible reasoning list (each summary part is a Markdown bullet,
// so the thinking segment renders as a list), then the answer heading. The last
// reasoning row gets a long single-delta tail immediately before the answer
// heading lands: on the before build the reasoning row is still fading while
// the heading is readable; on the after build every reasoning row is opaque.
const S3_ROWS = [
  "- Read the request and list the layout constraints.",
  "- Confirm the reveal window only covers the growing tail.",
];
const S3_ROW3_PREAMBLE = "- Check that completed blocks keep full opacity ";
const S3_ROW3_BURST =
  "while the answer heading streams in, so every reasoning row stays readable the entire time the reply is arriving.";
const S3_BURST =
  "## Findings\n" +
  "The reasoning list above was on screen while this heading streamed in.\n";
const S3_TAIL = [
  "All three reasoning rows stayed readable; none of them dimmed.\n",
  `${SETTLED(3)}\n`,
];

function scenarioFor(body) {
  const raw = typeof body === "string" ? body : JSON.stringify(body ?? "");
  if (raw.includes("PROOF-SCENARIO-3")) return 3;
  if (raw.includes("PROOF-SCENARIO-2")) return 2;
  return 1;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`);

// Per-scenario progress, exposed at GET /proof-state for still timing.
const state = {
  1: { status: "idle", startedAt: null, burstAt: null, secondBurstAt: null, doneAt: null },
  2: { status: "idle", startedAt: null, burstAt: null, secondBurstAt: null, doneAt: null },
  3: { status: "idle", startedAt: null, burstAt: null, secondBurstAt: null, doneAt: null },
};

function reasoningItem(id, steps) {
  return {
    type: "reasoning",
    id,
    summary: steps.map((step) => ({ type: "summary_text", text: step })),
  };
}

async function streamWords(res, base, text, delayMs) {
  for (const token of tokensOf(text)) {
    send(res, { ...base, delta: token });
    await delay(delayMs);
  }
}

async function streamReasoningRow(res, id, index, text, { preambleWords = null, burst = null } = {}) {
  send(res, {
    type: "response.reasoning_summary_part.added",
    item_id: id,
    output_index: 0,
    summary_index: index,
    part: { type: "summary_text", text: "" },
  });
  const base = {
    type: "response.reasoning_summary_text.delta",
    item_id: id,
    output_index: 0,
    summary_index: index,
  };
  if (preambleWords !== null) {
    await streamWords(res, base, preambleWords, wordDelayMs);
    send(res, { ...base, delta: burst });
  } else {
    await streamWords(res, base, text, wordDelayMs);
  }
  send(res, {
    type: "response.reasoning_summary_part.done",
    item_id: id,
    output_index: 0,
    summary_index: index,
    part: { type: "summary_text", text: text },
  });
}

async function streamScenario(res, scenarioId) {
  const st = state[scenarioId];
  st.status = "streaming";
  st.startedAt = Date.now();
  const reasoningId = `rs_${scenarioId}`;
  const messageId = `msg_${scenarioId}`;
  const hasReasoning = scenarioId === 3;
  const messageIndex = hasReasoning ? 1 : 0;

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  send(res, {
    type: "response.created",
    response: { id: `resp_${scenarioId}`, status: "in_progress", output: [] },
  });

  let reasoningOutput = null;
  if (hasReasoning) {
    send(res, {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: reasoningId, summary: [] },
    });
    const rows = [...S3_ROWS, S3_ROW3_PREAMBLE + S3_ROW3_BURST];
    for (const [index, row] of rows.entries()) {
      if (index === 2) {
        await streamReasoningRow(res, reasoningId, index, row, {
          preambleWords: S3_ROW3_PREAMBLE,
          burst: S3_ROW3_BURST,
        });
      } else {
        await streamReasoningRow(res, reasoningId, index, row);
      }
    }
    reasoningOutput = reasoningItem(reasoningId, rows);
    send(res, { type: "response.output_item.done", output_index: 0, item: reasoningOutput });
  }

  send(res, {
    type: "response.output_item.added",
    output_index: messageIndex,
    item: { type: "message", id: messageId, role: "assistant", status: "in_progress", content: [] },
  });
  send(res, {
    type: "response.content_part.added",
    item_id: messageId,
    output_index: messageIndex,
    content_index: 0,
    part: { type: "output_text", text: "" },
  });

  const textBase = {
    type: "response.output_text.delta",
    item_id: messageId,
    output_index: messageIndex,
    content_index: 0,
  };
  let text = "";
  const burst = (delta) => {
    send(res, { ...textBase, delta });
    text += delta;
  };
  const words = async (part, delayMs) => {
    for (const token of tokensOf(part)) {
      burst(token);
      await delay(delayMs);
    }
  };

  if (scenarioId === 1) {
    for (const part of S1_PREAMBLE) await words(part, wordDelayMs);
    burst(S1_BURST);
    st.burstAt = Date.now();
    st.status = "burst";
    for (const part of S1_TAIL) await words(part, 130);
  } else if (scenarioId === 2) {
    for (const part of S2_PREAMBLE) await words(part, wordDelayMs);
    burst(S2_BURST_A);
    st.burstAt = Date.now();
    st.status = "burst";
    await delay(S2_HOLD_MS);
    burst(S2_BURST_B);
    st.secondBurstAt = Date.now();
    for (const part of S2_TAIL) await words(part, 130);
  } else {
    burst(S3_BURST);
    st.burstAt = Date.now();
    st.status = "burst";
    for (const part of S3_TAIL) await words(part, 130);
  }

  send(res, {
    type: "response.output_text.done",
    item_id: messageId,
    output_index: messageIndex,
    content_index: 0,
    text,
  });
  const message = {
    type: "message",
    id: messageId,
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
  send(res, { type: "response.output_item.done", output_index: messageIndex, item: message });
  send(res, {
    type: "response.completed",
    response: {
      id: `resp_${scenarioId}`,
      status: "completed",
      output: [...(reasoningOutput ? [reasoningOutput] : []), message],
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    },
  });
  res.write("data: [DONE]\n\n");
  res.end();
  st.status = "done";
  st.doneAt = Date.now();
  console.log(`mock: scenario ${scenarioId} done (${text.length} chars)`);
}

const server = createServer((req, res) => {
  if (req.method === "GET" && (req.url === "/healthz" || req.url === "/")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.method === "GET" && req.url === "/proof-state") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ scenarios: state }));
    return;
  }
  if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [{ id: "gpt-5.6-luna", object: "model", created: 0, owned_by: "proof" }],
      }),
    );
    return;
  }
  if (req.method !== "POST" || !req.url?.startsWith("/v1/responses")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: `no route for ${req.method} ${req.url}` } }));
    return;
  }

  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    streamScenario(res, scenarioFor(body)).catch((error) => {
      console.error(`mock: scenario failed: ${error.message}`);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: { message: error.message } }));
    });
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock: listening on 127.0.0.1:${port} (word delay ${wordDelayMs} ms)`);
});
