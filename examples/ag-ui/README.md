# AG-UI Agent

A Mastra agent that speaks [AG-UI](https://docs.ag-ui.com), by way of [@ag-ui/mastra](https://www.npmjs.com/package/@ag-ui/mastra). Welt talks to it without an adapter, so this example does not use @welt-io/mastra. See Welt's [Agents That Speak AG-UI](https://github.com/iwamot/welt/blob/v0.12.0/docs/ag-ui.md).

It can tell the time, put a file in the thread, and ask for approval before a tool runs.

## Run Locally

Download the single-file agent and run it with Node.js 24, which runs TypeScript directly:

```sh
curl -O https://raw.githubusercontent.com/iwamot/welt-io-mastra/main/examples/ag-ui/src/main.ts
echo '{"type":"module"}' > package.json
npm install @ag-ui/mastra @ag-ui/client @ag-ui/core @ag-ui/encoder @mastra/client-js @mastra/core @mastra/dynamodb @ai-sdk/amazon-bedrock @aws-sdk/credential-providers zod
AWS_REGION='<region>' node main.ts
```

The server listens on port 8080. Connect Welt using its [local Quick Start](https://github.com/iwamot/welt/tree/v0.12.0#quick-start), with `AGENT_PROTOCOL=ag-ui` in Welt's environment. AWS credentials are resolved through the standard SDK chain.

`MODEL_ID` defaults to `global.anthropic.claude-sonnet-4-6`. `BEDROCK_REGION` selects the model's region; unset, it is `AWS_REGION`. Enable access to the selected model in Amazon Bedrock.

Ask "Give me a sample file" for a file, and "Run a dangerous action: restart staging" for the approval buttons.

## Approvals

The agent holds a run that waits for approval in memory, so an approval is lost when the process exits or AgentCore Runtime recycles the session. Name a DynamoDB table in `MASTRA_TABLE` to keep it there instead, so that whichever process receives the answer can resume it. Mastra deletes the run when it ends, and nothing is kept of the conversation after that. A small record without the conversation stays for each answered approval.

Create the table in `AWS_REGION`, and let DynamoDB remove the runs after a week, which is then how long an approval can wait:

```sh
aws dynamodb create-table --table-name '<table>' --region '<region>' \
  --billing-mode PAY_PER_REQUEST \
  --attribute-definitions \
    AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
    AttributeName=gsi1pk,AttributeType=S AttributeName=gsi1sk,AttributeType=S \
    AttributeName=gsi2pk,AttributeType=S AttributeName=gsi2sk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
  --global-secondary-indexes \
    'IndexName=gsi1,KeySchema=[{AttributeName=gsi1pk,KeyType=HASH},{AttributeName=gsi1sk,KeyType=RANGE}],Projection={ProjectionType=ALL}' \
    'IndexName=gsi2,KeySchema=[{AttributeName=gsi2pk,KeyType=HASH},{AttributeName=gsi2sk,KeyType=RANGE}],Projection={ProjectionType=ALL}'
aws dynamodb wait table-exists --table-name '<table>' --region '<region>'
aws dynamodb update-time-to-live --table-name '<table>' --region '<region>' \
  --time-to-live-specification Enabled=true,AttributeName=ttl
```

The agent needs the [permissions @mastra/dynamodb lists](https://mastra.ai/integrations/databases/dynamodb) on the table and its indexes.

DynamoDB takes items of up to 400 KB, and a run that waits for approval holds the conversation, with its files, more than once. In a long thread or one with files, asking for approval can therefore fail with an error in the thread, and the tool does not run. Mastra has [other storage](https://mastra.ai/reference/storage/overview) without that limit.

## Deploy

For AgentCore Runtime, set `HOST=0.0.0.0` and the runtime's protocol to `AGUI`, as in [Deploy AG-UI servers in AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-agui.html).
