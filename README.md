# Human-in-the-loop refund approval on Amazon Connect

A reusable pattern that lets an AI-powered self-service experience built in Amazon Connect Agentic CX Designer (ACXD) pause a high-value action, such as a bill credit or refund, get a real-time decision from a human approver, and resume the same conversation with the outcome. All without having to be transferred to a human agent. The implementation can be extended to add automated call-back if a caller does drop off the line, and provide an end-to-end automated process for the caller.

The solution uses an AWS CDK application, with Typescript for all lambda and CDK infrastructure.

## Architecture

![Simplified flow](architecture/05-simplified-flow.png)

Simplified flow: the AI agent escalates, the approver decides, and the caller hears the outcome live or on a callback.

![AWS architecture with AWS icons](architecture/04-aws-architecture-icons.png)

AWS architecture: both stacks with AWS icons, numbered to match the simplified flow.

See [architecture/architecture.md](architecture/architecture.md) for the detailed diagrams (caller journey, full AWS architecture, sequence) and their legends.

## Prerequisites

- An AWS account with permission to create Amazon Connect, Cases, Customer Profiles,
  S3, KMS, Secrets Manager, IAM, Lambda, DynamoDB, SQS, EventBridge and CloudWatch
  resources.
- Capacity for one more Amazon Connect instance (the default quota is 2 per account),
  and for one more claimed phone number.
- Node.js 22 or later, npm, and AWS CLI v2.
- AWS credentials for the target account as your default credentials. All commands
  below use them.

## Before you deploy: review `lib/config.ts`

All names and settings are in [`lib/config.ts`](lib/config.ts). Check them before the
first deploy. Changing some of them later replaces resources, including the Connect
instance.

| Setting | Default | What to check |
|---------|---------|---------------|
| `REGION` | `eu-west-2` (London) | The region to deploy to. It is set only here: your AWS profile's region does not change it. Amazon Connect, Cases and Agentic CX Designer must all be available in it. |
| `PROJECT_PREFIX` | `connect-hitl-demo` | Prefix for the instance alias, secret names, the callback EventBridge rule name and tags. To run a second copy in the same account and region, change it together with both stack names. |
| `STACK_NAME`, `AGENT_STACK_NAME` | `ConnectHitlDemo`, `ConnectHitlDemoAgent` | CloudFormation stack names for step 1 and step 3. |
| `ACXD_WORKSPACE_NAME`, `ACXD_APPLICATION_NAME` | `hitl-workspace`, `hitl-app` | Must match the names you create in step 2. |
| `ADMIN.username`, `ROUTING.approverUsername` | `hitl.admin`, `hitl.approver` | Sign-in names of the two users. |
| `PHONE_NUMBER` | UK (`GB`) direct-dial number | The number claimed in step 3, for inbound calls and as the callback caller ID. |
| `CALLBACK.allowedDestinationPrefixes` | `+44` | The callback only ever dials numbers that start with one of these. |
| `CALLBACK.maxCallAttempts`, `retryDelayMinutes` | `3`, `10` | How many times, and how far apart, the callback tries to reach the customer. |
| `CALLBACK.giveUpAfterHours` | `24` | Hard stop per case: after this, no more callbacks are tried and the record expires. |
| `VOICE` | Amy, Amazon Connect agentic voice | Voice in every contact flow. |

The demo is set up for the UK. If you use a region outside the UK, also review
`ROUTING.timeZone` (`Europe/London`), `ACXD_LOCALE` (`en-GB`, which must match the
voice), `VOICE`, `PHONE_NUMBER`, `CALLBACK.allowedDestinationPrefixes`, and the `£` in
the field labels in `CASE_FIELDS` and in `lib/acxd/hitl-main-flow.json`.

The `aws` commands in this guide use your AWS CLI default region, so set it to the same
region: `aws configure set region <REGION>`.

## Set up

Setup has four steps. Step 2 is done by hand in the browser because the Agentic CX
Designer API key can only be created there, and step 3 needs that key.

| Step | What |
|------|------|
| 1 | Install the dependencies, bootstrap CDK and deploy the contact center |
| 2 | Create the Agentic CX Designer API key |
| 3 | Deploy the AI agent, flows, phone number and callback |
| 4 | Sign in and test |

### Step 1: Deploy the contact center

Run these in the project folder (the one containing `package.json`).

1. **Install the dependencies.** This downloads the CDK, cdk-nag, the Agentic CX
   Designer SDK and the AWS SDK into `node_modules`, at the exact versions in
   `package-lock.json`. Run it once after you download the code, and again if
   `package.json` changes.

   ```bash
   npm ci
   ```

2. **Bootstrap CDK** in the account and region. Only needed once per account and
   region; skip it if CDK has been used there before.

   ```bash
   npx cdk bootstrap
   ```

3. **Deploy** (use your `STACK_NAME` if you changed it):

   ```bash
   npx cdk deploy ConnectHitlDemo
   ```

The deploy takes about two minutes and creates the Amazon Connect instance, encrypted
storage, Customer Profiles, Cases (fields, layout, rules, template and event stream), the
approval routing (queue, routing profile and security profile), two users
(`hitl.admin` and `hitl.approver`), and the `<PROJECT_PREFIX>/acxd-api-key` secret
with placeholder values for you to edit in step 2. See
[What gets deployed](#what-gets-deployed).

### Step 2: Create the Agentic CX Designer API key

The AI experience is deployed with the
[Agentic CX Designer (ACXD) SDK](https://docs.aws.amazon.com/connect/latest/devguide/acxd-sdk.html),
which authenticates with an API key belonging to an ACXD *programmatic user*. The first
programmatic user and its key can only be created in the ACXD workspace, by an
administrator.

1. **Sign in as `hitl.admin`.** Step 1 printed an `AdminPasswordSecret` output. Get
   the initial password from that secret: open it in the Secrets Manager console and
   choose **Retrieve secret value**, or run:

   ```bash
   aws secretsmanager get-secret-value --secret-id <AdminPasswordSecret> \
     --query SecretString --output text
   ```

   The secret is encrypted with the stack's customer managed KMS key, so your identity
   also needs `kms:Decrypt` on that key (administrators normally have it). Editing a
   secret (step 7 below) also needs `kms:GenerateDataKey` on the same key.

   Open the `AccessUrl`, sign in as `hitl.admin` and change the password. Use this
   user, not emergency access from the AWS console: Agentic CX Designer's workspace
   pages (workspaces, users, roles, programmatic users) need a signed-in Connect user.
2. **Open Agentic CX designer** from the navigation menu.
3. **Create the workspace.** The first time you open it, you are asked to create a
   workspace.
   - **Name:** `hitl-workspace` (your `ACXD_WORKSPACE_NAME`), exactly. Step 3 finds
     the workspace by this name.
   - **Add your teammates:** choose **Skip step**. Deployment uses the programmatic
     user below, not people; you can invite teammates later from **Workspace > Users**.
4. **Create the application.** You are then asked to create an application.
   - **Name:** `hitl-app` (your `ACXD_APPLICATION_NAME`), exactly. Step 3 finds the
     application by this name and deploys the AI conversation into it.
   - **Everything else:** leave as it is, including the language. Step 3 sets the
     application to English (United Kingdom) only, to match the voice.
   - **Chat variant (optional):** create a second application, `hitl-chat-app`, in the
     same workspace. See [Chat variant](#chat-variant-optional).
5. **Create a programmatic user.** Go to **Workspace > Users > API Access** and add a
   new user.
   - **Name:** `hitl-deploy`
   - **Roles:** deselect **Account admin**. The individual roles appear. Select the
     workspace **hitl-workspace** and the role **Workspace administrator**. This limits
     the key to this one workspace.
   - Choose **Create**.
6. **Generate the key.** Once the user is created, choose **API Keys** in the left
   menu, then **Generate API key**. Copy the key immediately: it is shown only once.
   It looks like `acxd_live_<prefix>.<secret>`.
7. **Edit the secret** that step 1 created. Don't create a new one. A workspace-scoped
   key can't look the workspace up by name, so the secret holds the workspace ID too.
   1. **Copy the workspace ID.** In Agentic CX designer, open `hitl-workspace`. The ID
      is the part of the browser URL between `/acxd/w/` and `/applications`:

      ```text
      https://<instance-alias>.my.connect.aws/acxd/w/<workspace-id>/applications
      ```

   2. In the AWS console, open **Secrets Manager** in your `REGION` (Europe (London)
      eu-west-2 by default).
   3. Open `<PROJECT_PREFIX>/acxd-api-key` (the `AcxdApiKeySecret` output). With the
      default `PROJECT_PREFIX` this is `connect-hitl-demo/acxd-api-key`.
   4. Choose **Retrieve secret value**, then **Edit**.
   5. Replace both placeholder values, and choose **Save**:

      | Key | Placeholder | Replace with |
      |-----|-------------|--------------|
      | `apiKey` | `REPLACE_WITH_ACXD_API_KEY` | the key from step 6 |
      | `workspaceId` | `REPLACE_WITH_WORKSPACE_ID` | the workspace ID from the URL |

   Use the workspace-scoped `hitl-deploy` key, not a key for an account admin. Both work, but an account admin key can change every workspace in the account.

### Step 3: Deploy the AI agent, flows, phone number and callback

```bash
npx cdk deploy --all
```

This deploys a second stack, `ConnectHitlDemoAgent`, in about five minutes. It uses the
key from step 2. If the secret still has its placeholder values, or the key can't open
the workspace, the deploy stops at the first resource with a message saying what to fix,
and rolls back.

It creates:

- **The AI conversation in `hitl-app`:** the context variables and the `HITLmain`
  flow. It sets the application to English (United Kingdom), then builds and deploys
  it to the `production` environment.
- **Contact flows:** `HITL-Refund-Inbound`, `HITL-Approval-Task` and
  `HITL-Refund-Outcome`.
- **A UK phone number,** linked to the inbound flow. It is also the caller ID for
  callbacks.
- **The callback:** an EventBridge rule on case changes, two Lambda functions, a
  DynamoDB table so nobody is called twice for the same attempt, and a dead-letter
  queue (encrypted with its own KMS key) with an alarm.

Note the `DemoPhoneNumber` output. From now on, use `npx cdk deploy --all` for any
update.

### Step 4: Sign in and test

1. **Get the approver's initial password** from the `ApproverPasswordSecret` output
   of step 1, the same way as the admin password:

   ```bash
   aws secretsmanager get-secret-value --secret-id <ApproverPasswordSecret> \
     --query SecretString --output text
   ```

2. **Sign in as the approver.** Open the `AccessUrl` in a separate browser profile (or a
   private window) and sign in as `hitl.approver`. Change the password, then open the
   agent workspace and set your status to **Available**.
3. **Live decision.** Call the `DemoPhoneNumber`. The AI agent greets Alex Morgan
   (account ACC-10422, current bill £500). Say you expected to pay about £100 because the
   bill used an estimated meter reading, and confirm. The agent says an approver needs to
   look at the credit and puts you on hold. In the agent workspace, accept the task and
   follow the [approver guide](#approver-guide). The AI agent comes back and tells you
   the outcome.
4. **Callback.** Call again, and this time hang up while on hold (or wait two minutes:
   the flow says it will call you back). Approve the case. Within about a minute you get
   a call from the demo number. Press 1 to hear the decision.

The approver must be **Available** for the live path. If no approver is available, the
flow skips the hold and goes straight to the callback path.

Connect-managed users have no "change at next sign-in" setting, and Connect only
accepts a password when the user is created. The secrets seed the initial passwords
only; do not edit or rotate them.

## Approver guide

1. **Accept the task.** While you are **Available** in the agent workspace, an approval
   task arrives as soon as a caller's request escalates. Accept it. The task is linked
   to its case, so the case opens automatically in a tab. The case ID and a summary of
   the request are also in the task description.
2. **Review the request.** In the case, the details are in the contact panel in the
   left column: *Requested credit*, the bill amounts, the dispute reason and the AI
   summary. *Customer status* shows whether the caller is still on the line.
3. **Record the decision.** Choose **Edit** on the case to show the custom fields. Set
   **Approval decision** and, for *Approved* or *Partially approved*, enter
   **Approved credit (£)**. Choose **Save**.
4. If the caller is waiting, the AI agent tells them the outcome straight away.
   Otherwise they get a callback.

## Chat variant (optional)

The same pattern in web chat, with the same approver and Billing Approvals queue. Human-in-the-loop
works with either cases or tasks: voice holds the decision on a case, and the chat variant records it
on the task itself, in **Decision** and **Note** fields from a task template. It is a separate stack,
`ConnectHitlChat`, and changes nothing in the voice stacks.

How a chat works:

1. **Pause.** The AI agent (`HITLchat` in `hitl-chat-app`) handles a refund request, such as a
   duplicate charge. It can't approve refunds, so once it has the details it sets a summary and the
   exact proposed action as context variables (plus `reviewNeeded=true`), tells the customer it has
   sent the request to the specialist team, and ends its turn, so the Agentic CX block exits through
   **Default** with them. The message carries a live status card (the `ReviewStatus` modality). The
   flow saves the details as contact attributes, creates the task from the template, and holds the
   chat in a **Wait** block. The customer stays in the conversation. It doesn't use an escalate node:
   in chat, a session that has escalated exits **Escalation** again straight after re-entry, so the
   AI agent couldn't carry on.
2. **Decision.** When the approver completes the task, the task-completed contact event in Amazon
   EventBridge invokes the resume function. It reads the decision from the task, posts it into the
   chat as a custom bot participant, and leaves, which releases the Wait block.
3. **Resume.** As in voice, the flow re-enters the Agentic CX block with the decision and the
   approver's note as context variables. In chat the block starts only when it receives a message from
   the customer's side, so the web page sends a hidden choice through the Touchpoint SDK once the
   decision is in, and the AI agent carries on without the customer typing.

The create-task function tags each approval task `hitl-approval=chat`, and the EventBridge rule only
matches completed tasks with that tag, so other tasks in the instance never invoke the resume function.
Each task is claimed once with a conditional write to DynamoDB, so a retried event can't resume the
chat twice.

| Decision | What the customer sees |
|----------|------------------------|
| `approve` | "Good news: our specialist team has approved your request: …", then the AI agent answers follow-ups |
| `deny` | "Our specialist team reviewed your request (…) and was not able to approve it.", then follow-ups |
| `guidance` | The AI agent explains the outcome, following the note |
| `take_over` | The chat moves to the `HITL-Chat-Handoff` queue for a person |

The greeting's **Check my bill**, **My data usage** and **Compare plans** chips are answered from
sample data in the AI agent's prompt (`lib/chat/acxd/hitl-chat-flow.json`), the same way the voice flow
uses a fixed customer and bill. **Talk to a person** hands the chat to the handoff queue.

If the approver hasn't decided within 15 minutes (`CHAT.waitSeconds`), the chat moves to the
handoff queue too. A decision made after that isn't posted: the flow clears `reviewPending` on the
timeout, and the resume function skips a chat that is no longer waiting, so the decision stays on the
task for the person who has the chat. To try this path sooner, deploy with `-c chatWaitSeconds=60`.

### Deploy

After step 1 and step 2 (with the `hitl-chat-app` application created). Step 3 (the voice AI agent,
flows and phone number) is not needed for chat, so you can try chat without claiming a phone number.

```bash
npx cdk deploy ConnectHitlDemo ConnectHitlChat -c chat=true --outputs-file cdk-outputs.json
```

Include `ConnectHitlDemo`: with `-c chat=true` it publishes one more output (its hours of operation,
for the handoff queue) that the chat stack reads. Deploying the chat stack on its own, or with
`--exclusively`, fails with "Fn::GetStackOutput references output … but this output was not found".

It creates the `HITLchat` flow (and its two custom modalities, `QuickReplies` and `ReviewStatus`) in
`hitl-chat-app`, the `HITL-Chat-Inbound` and `HITL-Chat-Approval-Task` contact flows, the
`HITL Chat Approval` task template, the `HITL-Chat-Handoff` queue, two Lambda functions (task
creation and resume), a DynamoDB table and the task-completed EventBridge rule. Add `-c chat=true` to
every later `cdk` command, including `destroy --all`, or the chat stack is left out.

To try **Take over**, add `HITL-Chat-Handoff` to a routing profile with the chat channel and assign
it to a user. The approver's routing profile is task-only.

### Test

1. Serve the sample page with the same AWS credentials you deployed with (for example
   `AWS_PROFILE=<your-profile> npm run serve:chat`), then open <http://localhost:8080>. It reads the
   instance, region and flow from `cdk-outputs.json`.
2. Sign in to the agent workspace as `hitl.approver` and set your status to **Available**.
3. Open the chat and ask for a refund: "I was charged twice in August, $89.99 on Aug 6 to my Visa
   4242. Please refund the duplicate." The AI agent says it has sent this to the specialist team, and
   the **With a specialist** card appears.
4. Accept the task. The description has the proposed action and summary. Set **Decision** and
   **Note**, then complete the task. The card changes to **Reviewed by a specialist**, the decision
   appears in the chat, and the AI agent answers follow-ups (try "Which card did it go to?").

The stack has no public endpoint. `serve-chat.mjs` runs on your machine, listens on localhost only,
and starts chats (`StartChatContact`) and reads their status (`GetContactAttributes`) with your own AWS
credentials, so your identity needs those two permissions on the instance. For a real website, start
chats from your own authenticated backend.

## Reference

### What gets deployed

Names below are the defaults from `lib/config.ts`.

**Step 1 (`ConnectHitlDemo`):**

- **Amazon Connect instance:** Connect-managed users, inbound and outbound voice, flow
  logs, Contact Lens and automatic best-voice selection. Every instance supports tasks;
  no setting is needed.
- **Encrypted storage:** an S3 bucket with a customer-managed KMS key (rotation on) for
  call recordings and Contact Lens output, chat transcripts and scheduled reports.
  Public access is blocked, TLS is enforced, versioning is on, and server access logs
  go to a separate bucket. The access-logs bucket is versioned too (noncurrent versions
  expire after 30 days, current logs after 365). The same key encrypts the three
  secrets (both initial passwords and the ACXD API key).
- **Customer Profiles** and **Cases**, both associated with the instance.
- **Admin user `hitl.admin`:** the instance's default *Admin* security profile and
  *Basic Routing Profile*. Connect creates those itself, so the stack looks them up by
  name while deploying, with a small function that only calls Connect's List APIs on
  this instance.
- **Approval routing:** 24/7 hours `HITL-Always-Open` (Europe/London), queue
  `HITL-Billing-Approvals`, routing profile `HITL-Approvers` (task channel only, one
  task at a time), security profile `HITL-Approver` and the user `hitl.approver`.
- **Cases data model:** see below.

| Output | Use |
|--------|-----|
| `AccessUrl` | Amazon Connect admin website and agent workspace |
| `AdminUsername`, `AdminPasswordSecret` | `hitl.admin` and the secret with its initial password |
| `ApproverUsername`, `ApproverPasswordSecret` | `hitl.approver` and the secret with its initial password |
| `AcxdApiKeySecret` | The secret you edit in step 2 with the ACXD API key and workspace ID |
| `InstanceId`, `CasesDomainId`, `CasesTemplateId` | Reference IDs |

The instance alias is `<PROJECT_PREFIX>-<8 hex characters>`. Aliases are globally
unique, so the suffix comes from the stack ID and stays the same for the life of the
stack. To choose your own, add `-c instanceAlias=<your-alias>` to the step 1 command.

**Step 3 (`ConnectHitlDemoAgent`):**

| Output | Use |
|--------|-----|
| `DemoPhoneNumber` | Call this number to start the demo |
| `InboundFlow` | Name of the inbound contact flow |
| `AcxdApplicationId`, `AcxdDeploymentAlias` | The Agentic CX Designer application and deployment the flows use |

The step 3 stack reads step 1 values with `Fn::GetStackOutput` rather than
CloudFormation exports, so step 1 can always be updated on its own.

### How a call works

1. **AI agent** (`HITLmain` in `hitl-app`): greets the customer, gathers the dispute
   and writes a summary. Credits under £20, or up to £50 on bills over £500, are applied
   straight away. Anything larger escalates.
2. **Inbound flow** (`HITL-Refund-Inbound`): saves the request as contact attributes,
   creates the case (*Pending*, customer *Waiting on the line*) and creates an approval
   task in `HITL-Billing-Approvals`.
3. **Hold:** if an approver is available, the caller hears hold music and updates
   while a Wait block listens for the case's *Approval decision* to change, for up to
   two minutes.
4. **Live decision:** the flow reads the decision from the case, sets *Customer
   status* to *Resumed with AI agent* and hands back to the AI agent, which tells the
   caller the outcome.
5. **No decision in time** (or nobody available): *Customer status* becomes *Callback
   when decided*. The caller is told they'll get a call back.
6. **Callback:** when the case is decided, the Cases event triggers the callback
   Lambda, which calls the customer from the demo number with `HITL-Refund-Outcome`.
   The customer presses 1, and the AI agent tells them the decision. Unanswered calls
   are retried (by default 3 attempts, 10 minutes apart; see `CALLBACK` in
   `lib/config.ts`). Every 5 minutes a reconciler also
   catches decisions whose event was missed. Each case has a hard stop: 24 hours after
   the first callback attempt nothing more is tried, and the record is deleted
   automatically.

### Demo stand-ins

This is a demo, so some parts stand in for real systems:

- **Customer and bill:** the AI agent uses fixed values: Alex Morgan, account
  ACC-10422, current bill £500.
- **Dispute details:** the AI agent asks for the expected amount and reason, but the
  flow then uses fixed values: expected £100, reason "estimated meter reading", credit
  £400. That keeps the demo predictable and keeps the AI away from the arithmetic. To use
  the customer's answers, replace the `define` nodes after the generative journey in
  `lib/acxd/hitl-main-flow.json`, ideally with a data request that calculates the credit.
- **Applying the credit:** the AI agent says the credit is applied; no billing system
  is called.

### Cases data model

Approvers see clear labels. Flows and code use the stable key and option values.

| Label (what approvers see) | Key | Type | Values |
|----------------------------|-----|------|--------|
| Approval decision | `approvalStatus` | Single select | Pending `pending`, Approved `approved`, Partially approved `partial`, Rejected `rejected` |
| Approved credit (£) | `approvedAmount` | Number | |
| Requested credit (£) | `adjustment` | Number | |
| Current bill (£) | `currentAmount` | Number | |
| Expected bill (£) | `expectedAmount` | Number | |
| Dispute reason | `reason` | Text (multi-line) | |
| AI conversation summary | `conversationSummary` | Text (multi-line) | |
| Customer status | `holdOutcome` | Single select | Waiting on the line `holding`, Resumed with AI agent `resumed`, Callback when decided `timeout` |
| Callback number | `callbackNumber` | Text | |

- **Layout:** the decision (Approval decision, Approved credit, Requested credit) sits
  in the top panel; the request details are below.
- **Rules:** *Approved credit* is hidden until the decision is *Approved* or
  *Partially approved*, and is then required, so an approval can't be saved without an
  amount.
- **Event stream:** case changes go to EventBridge (default bus) with `status`,
  `customer_id`, `last_updated_datetime` and every field above.

CloudFormation has no resource yet for single-select options or the case event stream,
so a small Lambda-backed custom resource in the stack sets those two.

### Rotating the ACXD API key

Each programmatic user can have up to two keys. Generate a second key for `hitl-deploy`
from **API Keys > Generate API key**. In Secrets Manager, open
`<PROJECT_PREFIX>/acxd-api-key`, choose **Retrieve secret value > Edit**, replace the
`apiKey` value and save. Then delete the old key.

## Clean up

```bash
npx cdk destroy --all
```

If you deployed the chat variant, add `-c chat=true` (`npx cdk destroy --all -c chat=true`), or the
chat stack is left behind and blocks deleting step 1.

Before you destroy, delete the `hitl-deploy` programmatic user in Agentic CX designer
(**Workspace > Users > API Access**).

This deletes the Connect instance and everything in the stacks, including the
`<PROJECT_PREFIX>/acxd-api-key` secret, and releases the phone number. **Three things
are retained** so recordings and transcripts are not lost: the storage bucket, the
access-logs bucket and the KMS key. When you no longer need them:

1. **Buckets:** in the S3 console, open each bucket whose name starts with
   your `STACK_NAME` in lower case (`connecthitldemo-` by default), choose **Empty**,
   then **Delete**. Empty the storage bucket first, then the access-logs bucket.
2. **KMS key:** in the KMS console, select the key described as
   `<PROJECT_PREFIX> Amazon Connect storage and secrets encryption` and choose
   **Key actions > Schedule key deletion** (7 days minimum).

The dead-letter queue's KMS key (`<PROJECT_PREFIX> HITL callback dead-letter queue
encryption`) is not retained: destroying the step 3 stack schedules it for deletion
after the KMS waiting period.

## Cost

Amazon Connect usage (including the AI agent, voice minutes, tasks and the claimed
phone number, which is charged daily), Contact Lens, Cases, Customer Profiles, S3, KMS,
Secrets Manager, Lambda, DynamoDB, SQS and CloudWatch are billed. See
[Amazon Connect pricing](https://aws.amazon.com/connect/pricing/).

## Data protection

The demo processes personal data: customer names, phone numbers (the inbound caller ID
and the Cases `callbackNumber` field), bill amounts, dispute reasons and AI conversation
summaries. It lives in:

- **Storage bucket** (KMS-encrypted, retained when the stacks are deleted): call
  recordings, Contact Lens output and chat transcripts.
- **Cases:** the case fields, and the case event stream to EventBridge. Events that
  fail to reach the callback Lambda are kept in the KMS-encrypted dead-letter queue for
  14 days.
- **Customer Profiles:** profiles expire after 366 days.
- **Amazon Connect contact records and contact attributes.**
- **DynamoDB callback ledger:** case and contact IDs, status, decision and attempt
  counts only (no phone numbers). Rows expire `CALLBACK.giveUpAfterHours` after the
  first callback attempt.
- **Lambda logs:** kept for one month. Phone numbers are masked.

If you adapt this pattern, you are responsible for meeting UK and EU GDPR, other local
data protection law and any financial services regulations that apply to you. That
includes a lawful basis for processing, retention periods, data subject requests and
call-recording notices. AWS secures the cloud; you secure what you build and store in
it. See the [AWS shared responsibility model](https://aws.amazon.com/compliance/shared-responsibility-model/),
[AWS Compliance](https://aws.amazon.com/compliance/),
the [AWS GDPR Center](https://aws.amazon.com/compliance/gdpr-center/),
[AWS data privacy](https://aws.amazon.com/compliance/data-privacy/),
[Data protection in Amazon Connect](https://docs.aws.amazon.com/connect/latest/adminguide/data-protection.html)
and [Compliance validation for Amazon Connect](https://docs.aws.amazon.com/connect/latest/adminguide/compliance-validation.html).

## Security notes

- Users are Connect-managed. No credentials are stored in this repository.
- The admin and approver passwords are generated in Secrets Manager and passed to
  Connect by a CloudFormation dynamic reference, so they never appear in the template.
  `hitl.admin` has full admin rights: change its password after first sign-in, and
  delete it if you create your own named admins.
- The ACXD API key lives only in Secrets Manager. Only the step 3 deploy function can
  read it.
- The three secrets are encrypted with the step 1 customer managed KMS key. Reading
  them (CLI or console) needs `kms:Decrypt` on that key as well as
  `secretsmanager:GetSecretValue`.
- The callback dead-letter queue has its own customer managed KMS key. Its explicit
  grants are to the case decision EventBridge rule (by `aws:SourceArn`) and the callback
  role; beyond that, IAM decides who can use it, as with the storage key.
- The storage key encrypts both the Connect storage and the three secrets, so anyone
  you give `kms:Decrypt` on it (for example, to read recordings) holds the KMS half of
  secret access. For production, use a dedicated key for secrets.
- Both key policies list their actions explicitly and grant them to the account, so IAM
  decides who can use each key; there is no `kms:*`. For production, replace the account
  principal with named key-administrator roles and the roles that use the key, and
  consider `kms:GrantIsForAWSResource` on `kms:CreateGrant` once you've tested the
  Connect storage association with it.
- Both buckets deny requests that don't use TLS, and both are versioned. The
  access-logs bucket has no server access logging of its own: it is the log destination
  for the storage bucket, and logging it to itself or back to the storage bucket would
  loop. Checkov `CKV_AWS_18` and cfn-guard `S3_BUCKET_LOGGING_ENABLED` are suppressed on
  that one bucket, with the reason in the template metadata.
- The default profiles and the hold-music prompt are looked up with Connect List APIs,
  which are authorized on the instance only, so the lookup roles have no wildcards.
- The IAM wildcards that remain are `<instance>/contact/*` for the callback (contact IDs
  only exist once a call is placed) and the one Cases domain's sub-resources for reading
  cases (case IDs are created at run time). Each is acknowledged in the code with its
  reason.
- The callback only dials numbers that start with an allowed prefix (`+44` by default),
  and calls each case at most `CALLBACK.maxCallAttempts` times.
- cdk-nag (AwsSolutions pack) runs on every synth and fails it on unacknowledged
  findings. Each acknowledgement in the code states its reason.

## License

Apache License 2.0. See [LICENSE](LICENSE).
