# Example Agent

The example agent for [Welt](https://github.com/iwamot/welt): the smallest complete agent that exercises the wire in both directions through @welt-io/mastra.

## Stack

| Package                                                                                | Role                         |
| -------------------------------------------------------------------------------------- | ---------------------------- |
| [Bedrock AgentCore SDK](https://github.com/aws/bedrock-agentcore-sdk-typescript)       | Serves the endpoint          |
| [Mastra](https://mastra.ai/)                                                           | Runs the model and the tools |
| [@ai-sdk/amazon-bedrock](https://ai-sdk.dev/providers/ai-sdk-providers/amazon-bedrock) | Provides the Bedrock model   |
| @welt-io/mastra                                                                        | Adapts the wire to Welt      |

## Run Locally

The agent runs on your machine as-is — [Welt's Quick Start](https://github.com/iwamot/welt/tree/v0.12.0#quick-start) starts here, before anything is deployed: the AgentCore SDK serves the same HTTP surface locally, on port 8080, that AgentCore Runtime serves in the cloud, and Welt's local mode invokes it there.

The agent keeps a run that stops for approval in an S3 bucket until its buttons are answered, so that the answer can resume it in whichever process receives it. [Create the session bucket](#create-the-session-bucket) first, then fetch the agent and run it with Node.js 24, which runs TypeScript directly, naming the bucket in `SESSION_BUCKET`:

```sh
curl -O https://raw.githubusercontent.com/iwamot/welt-io-mastra/main/examples/agent/src/main.ts
echo '{"type":"module"}' > package.json
npm install @welt-io/mastra @mastra/core @ai-sdk/amazon-bedrock @aws-sdk/credential-providers zod bedrock-agentcore @aws-sdk/client-s3
SESSION_BUCKET='<session-bucket>' BEDROCK_REGION=us-west-2 node main.ts
```

The process needs AWS credentials the standard SDK way — environment variables, `AWS_PROFILE`, an SSO session, `aws login` — because the model still runs on Amazon Bedrock, and the bucket is in S3.

`MODEL_ID` takes any Converse model with access enabled in the Amazon Bedrock console; unset, the agent uses `global.anthropic.claude-sonnet-4-6`, Anthropic Claude Sonnet 4.6 through Bedrock's global inference profile. The model is built in one place near the top of `main.ts`: the AI SDK's Bedrock provider, which speaks Converse to bedrock-runtime.

`BEDROCK_REGION` sends the model calls to a region of their own, and this example is the one that needs it locally: unlike credentials, the AI SDK's Bedrock provider resolves a region from `AWS_REGION` alone — not `AWS_DEFAULT_REGION`, not your AWS profile — and fails the call when neither that nor `BEDROCK_REGION` names one. Pass whichever region your model access lives in. Deployed, this is already handled: AgentCore Runtime and Lambda Web Functions name their own region in `AWS_REGION`.

## Create the Session Bucket

Create a bucket for the runs that wait for approval, and let S3 remove the ones nobody answers after a week:

```sh
aws s3 mb 's3://<session-bucket>' --region '<region>'
aws s3api put-bucket-lifecycle-configuration --bucket '<session-bucket>' \
  --lifecycle-configuration '{"Rules":[{"ID":"expire-interrupted","Filter":{"Prefix":"interrupted/"},"Status":"Enabled","Expiration":{"Days":7}}]}'
```

The agent reads and writes objects under `interrupted/` only. It may also look for a run that is no longer there, after a second press or a week's silence, and S3 reports that as missing rather than forbidden only to a role that may list the bucket. Save this policy as `session-policy.json`; the deploy steps below attach it to the agent's role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::<session-bucket>/interrupted/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<session-bucket>"
    }
  ]
}
```

## Deploy to AgentCore Runtime

Deploy with the [AgentCore CLI](https://github.com/aws/agentcore-cli):

```sh
agentcore create --name WeltExample
cd WeltExample
agentcore add runtime --name WeltExample --language typescript \
  --environment-variables '{"SESSION_BUCKET":"<session-bucket>"}'

curl -o app/WeltExample/main.ts https://raw.githubusercontent.com/iwamot/welt-io-mastra/main/examples/agent/src/main.ts
npm --prefix app/WeltExample install @welt-io/mastra @mastra/core @ai-sdk/amazon-bedrock @aws-sdk/credential-providers bedrock-agentcore zod @aws-sdk/client-s3
# @mastra/core's posthog-node imports this optional peer, and the CodeZip bundle fails to resolve it when absent
npm --prefix app/WeltExample install @opentelemetry/api

agentcore deploy
```

Then let the runtime's role use the bucket. `agentcore status --json` reports the agent runtime ARN; use the ID after `runtime/` in it as `<runtime-id>`, and its region as `<runtime-region>`:

```sh
role=$(aws bedrock-agentcore-control get-agent-runtime --region '<runtime-region>' \
  --agent-runtime-id '<runtime-id>' --query roleArn --output text)
aws iam put-role-policy --role-name "${role##*/}" \
  --policy-name welt-session-bucket --policy-document file://session-policy.json
```

The agent defaults to Anthropic Claude Sonnet 4.6 through Bedrock's global inference profile (`global.anthropic.claude-sonnet-4-6`) — enable access for it in the Amazon Bedrock console, or point the `MODEL_ID` environment variable at another Converse model — and `BEDROCK_REGION` at another region, to leave the model access where it already is. Both go in the `--environment-variables` JSON object on `agentcore add runtime`, next to `SESSION_BUCKET`. Welt's `AGENT_ARN` points at the agent runtime ARN.

### Verify the Deployment

Display the deployed Runtime ARN:

```sh
agentcore status --json
```

Use the ID after `runtime/` in that ARN as `<runtime-id>`, and its region as `<runtime-region>`. Invoke the agent directly with AgentCore CLI v1:

```sh
agentcore runtime invoke \
  --region '<runtime-region>' \
  --id '<runtime-id>' \
  --session-id manual-check-0000000000000000000000 \
  --content-type application/json \
  --accept text/event-stream \
  --payload '{"messages":[{"role":"user","content":[{"text":"Say hello in one sentence."}]}]}' \
  --json
```

This sends the same `messages` envelope Welt uses, exercising the deployed agent and adapter before connecting Slack. Look for the reply text in the response body's SSE `data:` lines, where each JSON event's `data` field carries a text chunk. The invoke command also works outside the AgentCore project directory.

### Remove the Deployment

Take the bucket policy off the runtime's role, then take the runtime out of the project and deploy the empty project, which deletes the CloudFormation stack, `AgentCore-WeltExample-default`:

```sh
aws iam delete-role-policy --role-name "${role##*/}" --policy-name welt-session-bucket
agentcore remove runtime --name WeltExample
agentcore deploy --yes
```

## Deploy to AWS Lambda Web Functions

The same `main.ts` also runs on [Lambda Web Functions](https://docs.aws.amazon.com/lambda/latest/dg/web-functions.html), on the `nodejs24.x` runtime, which runs TypeScript directly. There it serves on the address the runtime names in `AWS_LAMBDA_HTTP_ENDPOINT`, instead of port 8080. `aws lambda-web deploy` needs AWS CLI 2.42 or later.

Collect the agent and its dependencies in one directory:

```sh
mkdir build
cd build
curl -O https://raw.githubusercontent.com/iwamot/welt-io-mastra/main/examples/agent/src/main.ts
echo '{"type":"module"}' > package.json
npm install @welt-io/mastra @mastra/core @ai-sdk/amazon-bedrock @aws-sdk/credential-providers zod bedrock-agentcore @aws-sdk/client-s3
cd ..
```

Create the function's role, allowed to write logs, call the model, and use the session bucket:

```sh
aws iam create-role --role-name welt-example-web --assume-role-policy-document \
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
aws iam attach-role-policy --role-name welt-example-web \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
aws iam put-role-policy --role-name welt-example-web --policy-name welt-session-bucket \
  --policy-document file://session-policy.json
aws iam put-role-policy --role-name welt-example-web --policy-name bedrock-invoke \
  --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["bedrock:InvokeModel","bedrock:InvokeModelWithResponseStream"],"Resource":"*"}]}'
```

Deploy it behind an IAM-authenticated endpoint:

```sh
aws lambda-web deploy --name welt-example --code build --runtime nodejs24.x \
  --entry-point main.ts --execution-role-arn "arn:aws:iam::<account-id>:role/welt-example-web" \
  --env SESSION_BUCKET='<session-bucket>' --timeout-seconds 900 \
  --auth-type IamAuth --region '<region>' --create
```

`--timeout-seconds 900` lets a reply stream for up to 15 minutes, the most a Web Function request takes; the default is 30 seconds, and a reply that outlasts it is cut off. `MODEL_ID` and `BEDROCK_REGION` go in further `--env` options.

The command prints the endpoint URL. Point Welt at it with `AGENT_URL`, and have Welt sign its requests for Lambda:

```sh
AGENT_URL=https://<endpoint-id>.<shard>.lambda-web.<region>.on.aws
AGENT_SIGV4_SERVICE=lambda
AGENT_SIGV4_REGION=<region>
```

Welt's AWS identity needs `lambda:InvokeWebFunctionEndpoint` on `arn:aws:lambda:<region>:<account-id>:web-function/welt-example/endpoint/*`.

### Remove the Web Function

```sh
aws lambda-web delete-web-function --function-name welt-example --region '<region>'
aws iam delete-role-policy --role-name welt-example-web --policy-name welt-session-bucket
aws iam delete-role-policy --role-name welt-example-web --policy-name bedrock-invoke
aws iam detach-role-policy --role-name welt-example-web \
  --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
aws iam delete-role --role-name welt-example-web
```

## Tools

- `current_time` — the minimal tool: plain text streaming, nothing else. Ask "what time is it?" to see tool use in the thread.
- `create_sample_file` — writes a small CSV and returns it as a media part, which the model reads and Welt uploads to the thread as `sample.csv`. Mastra's `requireApproval` holds the call before it runs, so the thread gets **Approve** / **Reject** buttons first — the framework asking, where `sample_dangerous_action` below asks from inside the tool. Ask it for a sample file, then approve.
- `sample_dangerous_action` — a pretend dangerous action (no side effects, no extra AWS permissions) that pauses for human approval: Welt renders the pause as **Approve** / **Cancel** buttons plus a free-text field in the Slack thread, and whichever answer comes first — a press, or typed text — resumes the run. Ask "deploy api-service v1.2.3 to prod", then press a button or type something like "not now". See [Welt's Interrupts doc](https://github.com/iwamot/welt/blob/v0.12.0/docs/interrupts.md) for the round trip.
- `sample_draft_report` — drafts a small report, pauses to show it for approval, and on approval returns it as `report.md`. Drafting before the pause is the Mastra suspend pitfall: an interrupted tool re-executes from its start on resume, so the drafting sits in the first pass's branch and the draft waits out the pause in a map keyed on the tool call id, and is held in S3 with the run — the published file stays identical to the approved draft. A resume that cannot find the draft fails the tool rather than publish something the human never saw. Ask "draft a report about apples", then answer the buttons.

The two that produce files are named in the entrypoint's `filesFrom` — that is what puts their files in the thread, and a tool left out of it would hand its files to the model alone. The agent's instructions carry one line about those files: Mastra drops the filename on the way to the model, so the model sees each one as a document named by the Bedrock provider, and it is told to call files by the names their tools state — the names Welt uploads them under.

## Optional: file input

The agent can also read files uploaded to Slack — disabled by default. To try it, set in Welt's `.env`:

```sh
FILE_INPUT_MODALITIES=image,document
```

These two are what Claude models accept; `video` needs a model that takes video input — see [Welt's Files doc](https://github.com/iwamot/welt/blob/v0.12.0/docs/files.md).
