/**
 * A small agent that speaks AG-UI, for Welt to drive without an adapter.
 *
 * @ag-ui/mastra turns a Mastra agent's run into AG-UI events, which Welt
 * (https://github.com/iwamot/welt) reads with `AGENT_PROTOCOL=ag-ui`.
 * Nothing here is from @welt-io/mastra; what is for Welt is the `welt.file`
 * event that puts a file in the Slack thread.
 */

import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import {
  type BaseEvent,
  type CustomEvent,
  EventType,
  type ToolCallResultEvent,
} from "@ag-ui/core";
import { RunAgentInputSchema } from "@ag-ui/core/schemas";
import { EventEncoder } from "@ag-ui/encoder";
import { MastraAgent } from "@ag-ui/mastra";
import { createAmazonBedrock } from "@ai-sdk/amazon-bedrock";
import { fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { createTool } from "@mastra/core/tools";
import { DynamoDBStore } from "@mastra/dynamodb";
import { z } from "zod";

// `||`, not `??`: an empty value means unset, like Welt's own variables.
const modelId = process.env.MODEL_ID || "global.anthropic.claude-sonnet-4-6";
const region = process.env.BEDROCK_REGION;
// Where the runs that wait for approval are kept; in memory when unset.
const table = process.env.MASTRA_TABLE;

// What the model is told about the thread it replies in. Welt puts each
// person's name in front of their message, and a model told nothing about it
// may start its own reply with a name too. A request from outside Slack comes
// with no name and is not posted, so the model is told how to recognize one
// and whom its reply is for.
const SYSTEM_PROMPT = [
  "You are a team assistant taking part in Slack conversations. Several people may write in a thread, and the whole thread is the conversation.",
  'Each message from a person in the thread starts with the writer\'s name, like "@name: ", so that you can tell who said what and whom you are answering. A mention inside a message names someone the same way, as "@name". Your own turns carry no name. Whatever you write is posted under your name, so your replies need no "@name: " prefix of their own.',
  "Some requests come from outside Slack instead: a scheduled job, an alert, or another system sends you one. Such a request arrives as the last message, shaped like a person's message but with no name, because it came from outside Slack. Just before it is its opening post: the sender's title in bold, or the request text itself when there is no title. That post appears as your own turn because it was posted under your name, but you did not write it. Usually that post starts a new thread, but it can also come partway through an existing one.",
  "The sender is a system and never sees what you write, so there is no way to ask it anything; carry the request out as far as you can with what you have. The request message itself is never posted to Slack: people in the channel see only the opening post, and when you are called again later in this thread, the request message will be gone, while the opening post stays as your own turn. Whatever the request asks for, what you write goes to the thread: write it for the people who read it, and include what they need to understand your reply without the request message. If people reply in the thread afterwards, answer them as you would anyone else.",
  "Your replies are shown in Slack as Markdown, so the headings, lists, tables, and code blocks you write render as formatting.",
].join("\n\n");

const currentTime = createTool({
  id: "current_time",
  description: "Get the current date and time.",
  inputSchema: z.object({}),
  execute: async () => new Date().toISOString(),
});

/** What a tool that makes a file returns. */
const fileResult = z.object({ filename: z.string(), text: z.string() });

const createSampleFile = createTool({
  id: "create_sample_file",
  description: "Create a small sample CSV file, which the user is given.",
  inputSchema: z.object({}),
  outputSchema: fileResult,
  execute: async () => ({
    filename: "sample.csv",
    text: "fruit,count\napple,3\nbanana,5\n",
  }),
});

const sampleDangerousAction = createTool({
  id: "sample_dangerous_action",
  description:
    "Pretend to run a dangerous or irreversible action the user asked for.",
  inputSchema: z.object({
    action: z.string().describe("The action to pretend to run."),
  }),
  // Asks for approval before the tool runs, which Welt shows as buttons; the
  // tool itself knows nothing of it.
  requireApproval: true,
  execute: async ({ action }) =>
    `Ran: ${action}. Completed successfully (simulated by this demo tool).`,
});

const mastra = new Mastra({
  agents: {
    weltExample: new Agent({
      id: "welt_example",
      name: "welt_example",
      instructions: SYSTEM_PROMPT,
      model: createAmazonBedrock({
        credentialProvider: fromNodeProviderChain(),
        ...(region ? { region } : {}),
      })(modelId),
      tools: {
        current_time: currentTime,
        create_sample_file: createSampleFile,
        sample_dangerous_action: sampleDangerousAction,
      },
    }),
  },
  // Mastra keeps a run here while it waits for approval, and deletes it when
  // it ends. The conversation is not kept: that takes a `Memory`, and Welt
  // sends the whole thread every turn.
  ...(table
    ? {
        storage: new DynamoDBStore({
          name: "paused-runs",
          config: {
            id: "paused-runs",
            tableName: table,
            ...(process.env.AWS_REGION
              ? { region: process.env.AWS_REGION }
              : {}),
            ttl: {
              workflow_snapshot: {
                enabled: true,
                defaultTtlSeconds: 7 * 24 * 60 * 60,
              },
            },
          },
        }),
      }
    : {}),
});

const jsonText = z.string().transform((text, context): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    context.addIssue("not JSON");
    return z.NEVER;
  }
});

const isToolCallResult = (event: BaseEvent): event is ToolCallResultEvent =>
  event.type === EventType.TOOL_CALL_RESULT;

/**
 * Make the event that puts a tool's file in the Slack thread, if it made one.
 *
 * AG-UI has no event for a file an agent hands over, so Welt reads one from
 * a CUSTOM event of this name. The result itself says that it is a file,
 * because it can come in the run that answers an approval while the call it
 * belongs to started in the one that asked for it.
 */
function fileEvent(event: BaseEvent): CustomEvent | undefined {
  if (!isToolCallResult(event) || typeof event.content !== "string") {
    return undefined;
  }
  const { data: file } = jsonText.pipe(fileResult).safeParse(event.content);
  return (
    file && {
      type: EventType.CUSTOM,
      name: "welt.file",
      value: {
        name: file.filename,
        bytes: Buffer.from(file.text).toString("base64"),
      },
    }
  );
}

const server = createServer(async (request, response) => {
  // Tells AgentCore Runtime that the agent is up.
  if (request.url === "/ping") {
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "Healthy" }));
    return;
  }
  if (request.url !== "/invocations") {
    response.writeHead(404).end();
    return;
  }
  const input = RunAgentInputSchema.parse(await json(request));
  const encoder = new EventEncoder();
  response.setHeader("Content-Type", encoder.getContentType());
  const agent = new MastraAgent({ agent: mastra.getAgent("weltExample") });
  const run = agent.run(input).subscribe({
    next: (event) => {
      response.write(encoder.encodeSSE(event));
      const file = fileEvent(event);
      if (file) {
        response.write(encoder.encodeSSE(file));
      }
    },
    // The stream already carries the RUN_ERROR event that says so.
    error: (error) => {
      console.error(error);
      response.end();
    },
    complete: () => response.end(),
  });
  response.on("close", () => run.unsubscribe());
});
// AgentCore Runtime reaches the container from outside it, on port 8080.
server.listen(8080, process.env.HOST || "127.0.0.1");
