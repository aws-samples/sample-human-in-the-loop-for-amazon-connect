// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * HITL chat variant.
 *
 * Entry points:
 *
 * - createTaskHandler  invoked by the inbound flow when the AI agent asks for review: creates the approval
 *                      task from the task template, related to the chat, and tags it.
 * - resumeHandler      invoked by the EventBridge rule on a completed approval task. Claims the task
 *                      once, reads the decision fields from the task, stages them on the chat, then
 *                      posts the decision as a custom bot participant and leaves, which releases the Wait.
 *
 * The request and decision live in the chat's contact attributes, as in voice. DynamoDB only holds
 * task#<taskId>, the once-only claim. The sample web page is served locally (scripts/serve-chat.mjs),
 * so the stack has no public endpoint.
 */
import {
  ConnectClient,
  CreateParticipantCommand,
  DescribeContactCommand,
  GetContactAttributesCommand,
  ListContactReferencesCommand,
  StartTaskContactCommand,
  TagContactCommand,
  UpdateContactAttributesCommand,
  type ReferenceSummary,
} from '@aws-sdk/client-connect';
import {
  ConnectParticipantClient,
  CreateParticipantConnectionCommand,
  DisconnectParticipantCommand,
  SendMessageCommand,
} from '@aws-sdk/client-connectparticipant';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { ConnectContactFlowEvent, EventBridgeEvent } from 'aws-lambda';

// ---------------------------------------------------------------------------
// Configuration (all injected by the stack)
// ---------------------------------------------------------------------------
const env = (name: string): string => {
  const v = process.env[name];
  if (v === undefined) throw new Error(`Missing environment variable ${name}`);
  return v;
};

const INSTANCE_ID = env('CONNECT_INSTANCE_ID');
const TABLE = env('TABLE_NAME');
const TTL_SEC = Number(env('STATE_TTL_HOURS')) * 3600;
const DECISIONS = new Set(env('DECISIONS').split(','));
const DECISION_FIELD = env('DECISION_FIELD');
const NOTE_FIELD = env('NOTE_FIELD');
const TASK_TAG_KEY = env('TASK_TAG_KEY');
const TASK_TAG_VALUE = env('TASK_TAG_VALUE');

/** Keep the note well under the 32 KB contact-attribute limit. */
const MAX_VALUE_LEN = 1024;

const connect = new ConnectClient({});
const participant = new ConnectParticipantClient({});
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));

const nowSec = () => Math.floor(Date.now() / 1000);
const clip = (v: unknown) => String(v ?? '').slice(0, MAX_VALUE_LEN);
const isCondFail = (err: unknown) => (err as Error).name === 'ConditionalCheckFailedException';

const chatAttributes = async (chatId: string): Promise<Record<string, string>> =>
  (await connect.send(new GetContactAttributesCommand({ InstanceId: INSTANCE_ID, InitialContactId: chatId }))).Attributes ?? {};

// ---------------------------------------------------------------------------
// Approval task, created by the inbound flow
// ---------------------------------------------------------------------------
export const createTaskHandler = async (event: ConnectContactFlowEvent): Promise<{ taskId: string }> => {
  const chatId = event.Details.ContactData.ContactId;
  // The flow copied the AI agent's context variables (returned on its Default exit) into these attributes.
  const a = event.Details.ContactData.Attributes ?? {};
  const description = [
    `Proposed action: ${a.proposedAction}`,
    '',
    `Summary: ${a.summary}`,
    '',
    'Set Decision and add a Note, then complete the task. The customer is waiting in the chat.',
  ].join('\n');
  // The template names the approval task flow, so ContactFlowId is not passed (StartTaskContact
  // rejects both together). ClientToken makes a retried invocation return the same task.
  const task = await connect.send(
    new StartTaskContactCommand({
      InstanceId: INSTANCE_ID,
      TaskTemplateId: env('TASK_TEMPLATE_ID'),
      RelatedContactId: chatId,
      Name: `Approval review: ${a.proposedAction}`.slice(0, 512),
      Description: description.slice(0, 4096),
      ClientToken: chatId,
    }),
  );
  const taskId = task.ContactId!;
  // StartTaskContact takes no tags. Tag the task so the task-completed rule only matches this
  // variant's approval tasks, not every task in the instance.
  await connect.send(new TagContactCommand({ InstanceId: INSTANCE_ID, ContactId: taskId, Tags: { [TASK_TAG_KEY]: TASK_TAG_VALUE } }));
  console.log(JSON.stringify({ msg: 'task created', chatId, taskId }));
  return { taskId };
};

// ---------------------------------------------------------------------------
// Resume, on the task-completed contact event
// ---------------------------------------------------------------------------
interface ContactEventDetail {
  eventType?: string;
  channel?: string;
  contactId?: string;
  relatedContactId?: string;
}

export const resumeHandler = async (event: EventBridgeEvent<string, ContactEventDetail>) => {
  const { eventType, channel, contactId: taskId, relatedContactId: chatId } = event.detail ?? {};
  const logCtx = { eventId: event.id, taskId, chatId };
  if (eventType !== 'COMPLETED' || channel !== 'TASK' || !taskId || !chatId) return skip('not a completed task', logCtx);

  // The rule already matches on the task tag; this also checks the task belongs to a waiting chat
  // (the flow stored the task ID on the chat).
  const chatAttrs = await chatAttributes(chatId);
  if (chatAttrs.taskId !== taskId) return skip('not this chat\'s approval task', logCtx);

  // Claim the task before any work, so a retried or duplicate event can't resume the chat twice.
  try {
    await db.send(
      new PutCommand({
        TableName: TABLE,
        Item: { pk: `task#${taskId}`, claimedAt: nowSec(), expireAt: nowSec() + TTL_SEC },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  } catch (err) {
    if (isCondFail(err)) return skip('already claimed', logCtx);
    throw err;
  }

  const fields = await taskFields(taskId);
  const decision = (fields[DECISION_FIELD] ?? '').trim().toLowerCase();
  const note = clip(fields[NOTE_FIELD]).trim();
  if (!DECISIONS.has(decision)) {
    // Completed without a decision. The chat stays on hold, and the flow's Wait timeout hands it to a person.
    console.warn(JSON.stringify({ msg: 'task completed without a decision', ...logCtx, decision }));
    return { outcome: 'no decision' };
  }

  const chat = (await connect.send(new DescribeContactCommand({ InstanceId: INSTANCE_ID, ContactId: chatId }))).Contact;
  if (chat?.DisconnectTimestamp) return skip('chat already ended', logCtx);
  // The flow clears reviewPending when the Wait times out and the chat moves to a person. A decision
  // after that must not post into their chat or trigger the page's resume. Re-read just before posting.
  if ((await chatAttributes(chatId)).reviewPending !== 'true') return skip('chat no longer waiting for review', logCtx);

  // Stage the decision before releasing the Wait: the flow reads decisionReady and decision, and
  // passes decision and note to the AI agent as context variables when it re-enters the block.
  await connect.send(
    new UpdateContactAttributesCommand({
      InstanceId: INSTANCE_ID,
      InitialContactId: chatId,
      Attributes: { decisionReady: 'true', reviewPending: 'false', decision, note },
    }),
  );

  await postAndLeave(chatId, message(decision, (chatAttrs.proposedAction ?? 'your request').replace(/\.$/, '')));
  console.log(JSON.stringify({ msg: 'chat resumed', ...logCtx, decision }));
  return { outcome: 'resumed', decision };
};

/** Task template field values, as STRING contact references keyed by field name. */
async function taskFields(taskId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  let nextToken: string | undefined;
  do {
    const page = await connect.send(
      new ListContactReferencesCommand({ InstanceId: INSTANCE_ID, ContactId: taskId, ReferenceTypes: ['STRING'], NextToken: nextToken }),
    );
    for (const ref of page.ReferenceSummaryList ?? []) {
      const s = (ref as ReferenceSummary.StringMember).String;
      if (s?.Name) out[s.Name] = s.Value ?? '';
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return out;
}

/**
 * What the customer sees. Approve and deny are the specialist team's decision, restated with the action
 * that was reviewed. The note isn't posted: the AI agent gets it as a context variable (for guidance it's
 * private guidance for the AI agent, not a message).
 */
function message(decision: string, proposed: string): string {
  switch (decision) {
    case 'approve':
      return `Good news: our specialist team has approved your request: ${proposed}.`;
    case 'deny':
      return `Our specialist team reviewed your request (${proposed}) and was not able to approve it.`;
    case 'guidance':
      return 'Our specialist team has reviewed your request.';
    default:
      return "I'm connecting you with a specialist now.";
  }
}

/**
 * The way out of the flow's Wait block from outside it: join the chat as a custom bot, post the
 * message, and leave. The leave (DisconnectParticipant) releases the Wait.
 */
async function postAndLeave(chatId: string, content: string): Promise<void> {
  const joined = await connect.send(
    new CreateParticipantCommand({
      InstanceId: INSTANCE_ID,
      ContactId: chatId,
      ParticipantDetails: { ParticipantRole: 'CUSTOM_BOT', DisplayName: 'AnyCompany Specialist Team' },
    }),
  );
  // Connect straight away: the participant token is only valid briefly.
  const conn = await participant.send(
    new CreateParticipantConnectionCommand({
      ParticipantToken: joined.ParticipantCredentials!.ParticipantToken!,
      Type: ['CONNECTION_CREDENTIALS'],
      ConnectParticipant: true,
    }),
  );
  const ConnectionToken = conn.ConnectionCredentials!.ConnectionToken!;
  await participant.send(new SendMessageCommand({ ConnectionToken, ContentType: 'text/plain', Content: content }));
  await participant.send(new DisconnectParticipantCommand({ ConnectionToken }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function skip(reason: string, ctx: Record<string, unknown>) {
  console.log(JSON.stringify({ msg: 'skipped', reason, ...ctx }));
  return { outcome: 'skipped', reason };
}
