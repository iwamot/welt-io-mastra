/**
 * A small AgentCore agent that Welt can drive.
 *
 * Receives Welt's payload, feeds it to a Mastra agent, and streams back
 * the renderable subset of its stream chunks — BedrockAgentCoreApp emits
 * each one as SSE, which Welt (https://github.com/iwamot/welt) renders
 * into Slack. `startReply` reads which envelope Welt sent (a conversation
 * turn, or the answers that resume an interrupted run), decodes it, and
 * starts the streams that answer it; `renderableEvents` reduces what they
 * carry. Keeping an interrupted run until its buttons are answered is
 * this file's job, below: it keeps each one in S3, so that the answers can
 * resume it wherever they arrive.
 *
 * This example is a standalone deployable; Welt drives it only through
 * the JSON wire contract, which @welt-io/mastra adapts in both directions.
 */

import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { createTool } from "@mastra/core/tools";
import type { WorkflowRunState } from "@mastra/core/workflows";
import type { ToolResultContent } from "@welt-io/mastra";
import { interruptReason, renderableEvents, startReply } from "@welt-io/mastra";
import { BedrockAgentCoreApp } from "bedrock-agentcore/runtime";
import { z } from "zod";

// The model is the one place that decides which Bedrock endpoint, API, and
// region the agent talks to; nothing else in this file depends on that
// choice. The AI SDK's Bedrock provider speaks Converse to bedrock-runtime,
// so MODEL_ID takes any Converse model there. The AWS SDK provider chain
// picks up the AgentCore Runtime workload credentials; the AI SDK's default
// env-var resolution would not. The region has no such chain to fall back
// on: BEDROCK_REGION names it, and unset the provider reads AWS_REGION and
// nothing else — not AWS_DEFAULT_REGION, not the profile. `||`, not `??`: an
// empty value means unset, like Welt's own variables.
const bedrock = createAmazonBedrock({
  credentialProvider: fromNodeProviderChain(),
  ...(process.env.BEDROCK_REGION ? { region: process.env.BEDROCK_REGION } : {}),
});
const model = bedrock(
  process.env.MODEL_ID || "global.anthropic.claude-sonnet-4-6",
);

const currentTime = createTool({
  id: "current_time",
  description: "Get the current date and time.",
  inputSchema: z.object({}),
  execute: async () => new Date().toISOString(),
});

/** Build tool-result content that says something and nothing more. */
function textContent(text: string): ToolResultContent {
  return { type: "content", value: [{ type: "text", text }] };
}

/**
 * Build the tool-result content that hands the model one file.
 *
 * A media part is how a tool gives the model a file, and the tool's
 * `toModelOutput` is what puts the content in front of it. The `filename`
 * is the name @welt-io/mastra uploads the file under, free of the run's
 * other files: the Bedrock provider names the document it builds itself,
 * so nothing competes for the name a human reads.
 */
function fileContent(
  text: string,
  filename: string,
  mediaType: string,
  data: Uint8Array,
): ToolResultContent {
  return {
    type: "content",
    value: [
      { type: "text", text },
      {
        type: "media",
        data: Buffer.from(data).toString("base64"),
        mediaType,
        filename,
      },
    ],
  };
}

const createSampleFile = createTool({
  id: "create_sample_file",
  description: "Create a small sample CSV file.",
  inputSchema: z.object({}),
  // A sample of the other pause: Mastra holds the call before the tool
  // runs, and the adapter turns that into Welt's Approve / Reject
  // buttons. The pause below in `sample_dangerous_action` is the tool's
  // own, and reaches the thread the same way.
  requireApproval: true,
  execute: async () =>
    fileContent(
      "Created sample.csv.",
      "sample.csv",
      "text/csv",
      new TextEncoder().encode("fruit,count\napple,3\nbanana,5\n"),
    ),
  // The raw result is the agent's to keep; this is what the model sees.
  toModelOutput: (output) => output,
});

const sampleDangerousAction = createTool({
  id: "sample_dangerous_action",
  description:
    "Pretend to run a dangerous or irreversible action the user asked for.",
  inputSchema: z.object({
    action: z.string().describe("The action to pretend to run."),
  }),
  resumeSchema: z.union([z.boolean(), z.string()]),
  // A sample of the approval round trip: the suspend below pauses the run
  // until someone answers in the Slack thread — with the buttons, or by
  // typing an answer into the text field. Nothing is actually
  // executed.
  execute: async (input, context) => {
    const answer = context?.agent?.resumeData;
    if (answer === undefined) {
      await context?.agent?.suspend(
        interruptReason({
          message: `May I run this dangerous action? — ${input.action}`,
          approve: {},
          reject: { label: "Cancel" },
          input: { label: "Or type your answer" },
        }),
      );
      return undefined;
    }
    if (answer === true) {
      return `Ran: ${input.action}. Completed successfully (simulated by this demo tool).`;
    }
    if (answer === false) {
      return "The action was cancelled by the user.";
    }
    return `The action was not run. The user answered: ${answer}`;
  },
});

// Draft bodies by tool call id, dropped as soon as their call is answered.
const drafts = new Map<string, string>();

const sampleDraftReport = createTool({
  id: "sample_draft_report",
  description: "Draft a small report on a topic and ask whether to publish it.",
  inputSchema: z.object({
    topic: z.string().describe("The report topic."),
  }),
  resumeSchema: z.string(),
  // A sample of work before a suspend: the draft is written first, then the
  // run pauses to show it for the publish decision, and approval returns
  // the approved draft as a markdown file.
  execute: async (input, context) => {
    const toolCallId = context?.agent?.toolCallId;
    if (toolCallId === undefined) {
      throw new Error("This tool needs its tool call id to keep the draft.");
    }
    const answer = context?.agent?.resumeData;
    if (answer === undefined) {
      // Drafting belongs in this branch alone: Mastra re-executes the tool
      // from its start on resume, and a redraft (timestamped here to make
      // that visible) would publish something other than what the human
      // approved. The draft outlives the pause in the map, and is held with
      // the run: the suspend payload does come back on resume, but it is the
      // reason Welt reads, whose keys leave no room for the draft apart from
      // the question's own text.
      const draft =
        `# ${input.topic}\n\nEverything about ${input.topic} is going well.\n\n` +
        `_Drafted at ${new Date().toISOString()}._\n`;
      drafts.set(toolCallId, draft);
      await context?.agent?.suspend(
        interruptReason({
          message: `May I publish this draft?\n\n\`\`\`\n${draft}\`\`\``,
          options: [
            { value: "Publish", style: "primary" },
            { value: "Discard" },
          ],
          input: { label: "Or type your answer" },
        }),
      );
      return undefined;
    }
    // The draft is what the human approved, so there is nothing to fall back
    // to: publishing an empty file — or a redraft — would publish something
    // other than what they saw.
    const draft = drafts.get(toolCallId);
    if (draft === undefined) {
      throw new Error("The approved draft is gone; it is held with the run.");
    }
    drafts.delete(toolCallId);
    if (answer === "Publish") {
      return fileContent(
        "The user answered the publish question in the thread by pressing" +
          " Publish, so this draft is already published there as report.md." +
          " The publish flow is complete; nothing is left to approve.",
        "report.md",
        "text/markdown",
        new TextEncoder().encode(draft),
      );
    }
    if (answer === "Discard") {
      return textContent(
        "The user discarded the draft; nothing was published.",
      );
    }
    return textContent(
      `The draft was not published. The user answered: ${answer}`,
    );
  },
  toModelOutput: (output) => output,
});

// The tools whose files belong in the Slack thread. A tool left out keeps
// its files to the model — this agent has none, but an agent that reads
// documents for the model would.
const FILES_FROM = ["create_sample_file", "sample_draft_report"];

// The agent lives on a Mastra instance and is driven through it, because
// that instance is what holds an interrupted run: an Agent streamed on its
// own keeps no suspended run for `resumeStream` to find.
// What the model is told about the thread it replies in. Welt puts each
// person's name in front of their message, and a model told nothing about
// it may start its own reply with a name too. A request from outside Slack
// comes with no name and is not posted, so the model is told how to
// recognize one and whom its reply is for.
const SYSTEM_PROMPT = [
  "You are a team assistant taking part in Slack conversations. Several people may write in a thread, and the whole thread is the conversation.",
  'Each message from a person in the thread starts with the writer\'s name, like "@name: ", so that you can tell who said what and whom you are answering. A mention inside a message names someone the same way, as "@name". Your own turns carry no name. Whatever you write is posted under your name, so your replies need no "@name: " prefix of their own.',
  "Some requests come from outside Slack instead: a scheduled job, an alert, or another system sends you one. Such a request arrives as the last message, shaped like a person's message but with no name, because it came from outside Slack. Just before it is its opening post: the sender's title in bold, or the request text itself when there is no title. That post appears as your own turn because it was posted under your name, but you did not write it. Usually that post starts a new thread, but it can also come partway through an existing one.",
  "The sender is a system and never sees what you write, so there is no way to ask it anything; carry the request out as far as you can with what you have. The request message itself is never posted to Slack: people in the channel see only the opening post, and when you are called again later in this thread, the request message will be gone, while the opening post stays as your own turn. Whatever the request asks for, what you write goes to the thread: write it for the people who read it, and include what they need to understand your reply without the request message. If people reply in the thread afterwards, answer them as you would anyone else.",
  "Your replies are shown in Slack as Markdown, so the headings, lists, tables, and code blocks you write render as formatting.",
  "Files reach the thread under the names their tools state, so refer to a file by the name its tool gave it: that is the name people see in the thread.",
].join("\n\n");

const mastra = new Mastra({
  agents: {
    weltExample: new Agent({
      id: "welt-example-agent",
      name: "Welt example agent",
      description:
        "A sample agent that replies in a Slack thread through Welt.",
      // The last paragraph: a document's name is the model's handle on it,
      // not the filename a human reads — and here the two differ: Mastra
      // drops the filename from tool result content, so the Bedrock provider
      // falls back to naming the document it builds (`document-1`) while
      // Welt uploads under the name the tool gave. Left unsaid, the model
      // announces the name the user cannot see.
      instructions: SYSTEM_PROMPT,
      model,
      // The record keys are the tool names the model and the thread see.
      tools: {
        current_time: currentTime,
        create_sample_file: createSampleFile,
        sample_dangerous_action: sampleDangerousAction,
        sample_draft_report: sampleDraftReport,
      },
    }),
  },
});
const agent = mastra.getAgent("weltExample");

// The runs that stopped for approval, held in S3 under the ids of the tool
// calls they stopped on — Welt sends those back when the buttons are
// answered, and the request that carries them may reach another process or
// machine than the one that stopped. A run lives in the workflows store of
// the `Mastra` instance above, in this process's memory, as the snapshots of
// the workflows that make up the agent's loop, all under the run's id;
// holding it copies them out of that store, and resuming it copies them
// back in.
const bucket = process.env.SESSION_BUCKET;
if (!bucket) {
  throw new Error(
    "SESSION_BUCKET must name the bucket that holds interrupted runs.",
  );
}
// The bucket may be in another region than the agent; follow S3 there.
const s3 = new S3Client({ followRegionRedirects: true });

function heldKey(interruptId: string): string {
  return `interrupted/${interruptId}.json`;
}

/** What one held object carries: the run, its drafts, and its stop's ids. */
type Held = {
  interruptIds: string[];
  runId: string;
  snapshots: { workflowName: string; snapshot: WorkflowRunState | string }[];
  drafts: Record<string, string>;
};

async function workflows() {
  const store = await mastra.getStorage()?.getStore("workflows");
  if (store === undefined) {
    throw new Error("The Mastra instance keeps its runs in a workflows store.");
  }
  return store;
}

/** The snapshots the workflows store keeps under one run id. */
async function runsOf(runId: string) {
  const { runs } = await (await workflows()).listWorkflowRuns();
  return runs.filter((run) => run.runId === runId);
}

/**
 * Keep a stopped run until its questions are answered.
 *
 * Every id of the stop gets the same object, since the answers name any of
 * them. The drafts the stop's tool calls wrote go with it, and leave this
 * process's map.
 */
async function hold(runId: string, interruptIds: string[]): Promise<void> {
  const held: Held = {
    interruptIds,
    runId,
    snapshots: (await runsOf(runId)).map(({ workflowName, snapshot }) => ({
      workflowName,
      snapshot,
    })),
    drafts: Object.fromEntries(
      interruptIds.flatMap((id) => {
        const draft = drafts.get(id);
        drafts.delete(id);
        return draft === undefined ? [] : [[id, draft]];
      }),
    ),
  };
  const body = JSON.stringify(held);
  await Promise.all(
    interruptIds.map((id) =>
      s3.send(
        new PutObjectCommand({ Bucket: bucket, Key: heldKey(id), Body: body }),
      ),
    ),
  );
}

/** Read the object held under a tool call id, if one is held. */
async function heldBody(interruptId: string): Promise<string | undefined> {
  try {
    const held = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: heldKey(interruptId) }),
    );
    return await held.Body?.transformToString();
  } catch (error) {
    if (error instanceof NoSuchKey) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Put the held run the answered questions belong to back in the workflows
 * store, and return its id.
 *
 * A stop's questions are answered together, so every id in one payload
 * names the same run, and the whole stop is dropped from S3 here, before
 * the resume runs. An answered id no longer held means the run was answered
 * already or cleared, and there is nothing left to resume.
 */
async function resumed(answers: Record<string, unknown>): Promise<string> {
  for (const answeredId of Object.keys(answers)) {
    const body = await heldBody(answeredId);
    if (body === undefined) {
      continue;
    }
    const held: Held = JSON.parse(body);
    const store = await workflows();
    for (const { workflowName, snapshot } of held.snapshots) {
      await store.persistWorkflowSnapshot({
        workflowName,
        runId: held.runId,
        snapshot:
          typeof snapshot === "string"
            ? (JSON.parse(snapshot) as WorkflowRunState)
            : snapshot,
      });
    }
    for (const [id, draft] of Object.entries(held.drafts)) {
      drafts.set(id, draft);
    }
    await Promise.all(
      held.interruptIds.map((id) =>
        s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: heldKey(id) })),
      ),
    );
    return held.runId;
  }
  throw new Error("No interrupted run to resume in this session.");
}

/**
 * Let a request's run go from the workflows store once the request is done
 * with it: a stopped run is held in S3 by then, and a finished one needs
 * nothing more. A process serves many requests, and the store is its memory.
 */
async function release(runId: string): Promise<void> {
  const store = await workflows();
  for (const { workflowName } of await runsOf(runId)) {
    await store.deleteWorkflowRunById({ runId, workflowName });
  }
}

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    async *process(payload: unknown) {
      const envelope = payload as {
        interrupt_responses?: Record<string, unknown>;
      };
      const answers = envelope.interrupt_responses;
      const runId = answers === undefined ? undefined : await resumed(answers);

      // A resume is one stream per answer; a conversation turn is one.
      const interruptIds: string[] = [];
      let streamRunId: string | undefined;
      try {
        for await (const stream of startReply(agent, payload, {
          ...(runId === undefined ? {} : { runId }),
        })) {
          streamRunId = stream.runId;
          for await (const event of renderableEvents(stream.fullStream, {
            filesFrom: FILES_FROM,
          })) {
            if ("interrupt" in event) {
              interruptIds.push(event.interrupt.id);
            }
            // The AgentCore Runtime SDK puts a yielded object's `data`
            // field on the SSE `data:` line.
            yield { data: event };
          }
        }
        if (streamRunId !== undefined && interruptIds.length > 0) {
          // The run stopped, and it is what answers these questions when
          // the buttons come back.
          await hold(streamRunId, interruptIds);
        }
      } finally {
        const done = streamRunId ?? runId;
        if (done !== undefined) {
          await release(done);
        }
      }
    },
  },
});

// Lambda Web Functions name the address to serve on, as host:port; AgentCore
// Runtime, and a local run, take the SDK's default of port 8080.
const lambdaEndpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
if (lambdaEndpoint) {
  const colon = lambdaEndpoint.lastIndexOf(":");
  app.run({
    host: lambdaEndpoint.slice(0, colon),
    port: Number(lambdaEndpoint.slice(colon + 1)),
  });
} else {
  app.run();
}
