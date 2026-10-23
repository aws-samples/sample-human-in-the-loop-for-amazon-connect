// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * HITL refund-approval callback.
 *
 * Entry points:
 *
 * - eventHandler      invoked by the EventBridge rule on "Amazon Connect Cases Change"
 *                     CASE.UPDATED events where approvalStatus changed.
 * - reconcileHandler  invoked on a schedule, two phases:
 *                     1. Cases -> EventBridge delivery is best-effort, so sweep recently
 *                        decided open cases and call back any the event missed.
 *                     2. Follow up placed callbacks. Only a callback where the customer
 *                        pressed 1 (callbackReached=true) counts as delivered; anything
 *                        else is retried up to MAX_CALL_ATTEMPTS, RETRY_DELAY apart.
 *
 * Ledger states per case: IN_PROGRESS -> CALLED -> REACHED | NOT_REACHED | SUPERSEDED
 * (or a terminal FAILED_NO_NUMBER / BLOCKED_DESTINATION before any call).
 *
 * Duplicates (repeated events, event + reconciler racing) are suppressed by a DynamoDB
 * ledger keyed on caseId, plus a deterministic ClientToken on StartOutboundVoiceContact
 * as a second, server-side guard.
 */
import {
  ConnectClient,
  DescribeContactCommand,
  GetContactAttributesCommand,
  StartOutboundVoiceContactCommand,
  type Contact,
} from '@aws-sdk/client-connect';
import {
  ConnectCasesClient,
  GetCaseCommand,
  SearchCasesCommand,
  SearchRelatedItemsCommand,
  type CaseFilter,
  type FieldValueUnion,
  type SearchRelatedItemsResponseItem,
} from '@aws-sdk/client-connectcases';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  PutCommand,
  ScanCommand,
  UpdateCommand,
  type ScanCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { EventBridgeEvent } from 'aws-lambda';

// ---------------------------------------------------------------------------
// Configuration (all injected by the stack)
// ---------------------------------------------------------------------------
const env = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing environment variable ${name}`);
  return v;
};

const INSTANCE_ID = env('CONNECT_INSTANCE_ID');
const CALLBACK_FLOW_ID = env('CALLBACK_CONTACT_FLOW_ID');
const SOURCE_PHONE_NUMBER = env('SOURCE_PHONE_NUMBER');
const CASES_DOMAIN_ID = env('CASES_DOMAIN_ID');
const CASE_TEMPLATE_ID = env('CASE_TEMPLATE_ID');
const LEDGER_TABLE = env('LEDGER_TABLE_NAME');

const APPROVAL_STATUS_FIELD = env('APPROVAL_STATUS_FIELD_ID');
const HOLD_OUTCOME_FIELD = env('HOLD_OUTCOME_FIELD_ID');
const CALLBACK_NUMBER_FIELD = env('CALLBACK_NUMBER_FIELD_ID');

const csv = (s: string) => s.split(',').map((v) => v.trim()).filter(Boolean);
const DECISION_VALUES = new Set(csv(env('DECISION_VALUES', 'approved,rejected,partial')));
/** holdOutcome value written by the inbound flow when the decision was delivered live. */
const LIVE_RESUMED_VALUE = env('LIVE_RESUMED_VALUE', 'resumed');

/** Contact attribute name -> case field id. Passed to the callback flow verbatim. */
const ATTRIBUTE_FIELDS = JSON.parse(env('ATTRIBUTE_FIELDS_JSON', '{}')) as Record<string, string>;

/** Only dial numbers starting with one of these prefixes (toll-fraud / wrong-number guard). */
const ALLOWED_PREFIXES = csv(env('ALLOWED_DESTINATION_PREFIXES', '+44'));

const RECONCILE_LOOKBACK_MIN = Number(env('RECONCILE_LOOKBACK_MINUTES', '60'));
/** Give the event path a head start before the reconciler touches a case. */
const RECONCILE_MIN_AGE_SEC = Number(env('RECONCILE_MIN_AGE_SECONDS', '120'));
/** How long an IN_PROGRESS ledger claim blocks other invocations before it can be retaken. */
const CLAIM_LEASE_SEC = Number(env('CLAIM_LEASE_SECONDS', '300'));
/**
 * Hard stop per case. The ledger row's expireAt is set when the case is claimed and is
 * never extended by retries. Rows past expireAt are ignored straight away (DynamoDB TTL
 * can take a day or two to delete them), so nothing is tried after this.
 */
const LEDGER_TTL_SEC = Number(env('LEDGER_TTL_HOURS', '24')) * 3600;

/**
 * Retry policy. A call only counts as delivered when the callback flow sets
 * REACHED_ATTRIBUTE=true (the customer pressed 1). "Connected" is not enough:
 * mobile networks can answer an unanswered call themselves.
 */
const MAX_CALL_ATTEMPTS = Number(env('MAX_CALL_ATTEMPTS', '3'));
const RETRY_DELAY_SEC = Number(env('RETRY_DELAY_MINUTES', '10')) * 60;
const REACHED_ATTRIBUTE = env('REACHED_ATTRIBUTE', 'callbackReached');

const E164 = /^\+[1-9]\d{6,14}$/;
/** Keep the payload well under the 32 KB contact-attribute limit. */
const MAX_ATTR_VALUE_LEN = 1024;

const connect = new ConnectClient({});
const cases = new ConnectCasesClient({});
const ledger = DynamoDBDocumentClient.from(new DynamoDBClient({}));

type Fields = Record<string, string | undefined>;
type Outcome = 'called' | 'skipped' | 'failed';
interface Result {
  outcome: Outcome | 'reached';
  reason: string;
  [k: string]: unknown;
}
interface LedgerItem {
  caseId: string;
  status: string;
  decision?: string;
  contactId?: string;
  attempt?: number;
  leaseExpiresAt?: number;
  expireAt?: number;
}

const isCondFail = (err: unknown) => (err as Error).name === 'ConditionalCheckFailedException';
const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------
interface CaseChangeDetail {
  eventType?: string;
  changedFieldIds?: string[];
  case?: { caseId?: string; templateId?: string; fields?: Record<string, { value?: FieldValueUnion }> };
}

export const eventHandler = async (event: EventBridgeEvent<string, CaseChangeDetail>): Promise<Result> => {
  const detail = event.detail ?? {};
  const kase = detail.case ?? {};
  const caseId = kase.caseId;
  const logCtx = { eventId: event.id, caseId, eventType: detail.eventType };

  // The rule pattern already filters on most of this; re-check so a loosened pattern
  // (or a test invoke) can never trigger a call by accident.
  if (detail.eventType !== 'CASE.UPDATED' || !caseId) return result('skipped', 'not a case update', logCtx);
  if (kase.templateId !== CASE_TEMPLATE_ID) return result('skipped', 'different case template', logCtx);
  if (!(detail.changedFieldIds ?? []).includes(APPROVAL_STATUS_FIELD)) {
    return result('skipped', 'approvalStatus not changed in this edit', logCtx);
  }

  const fields = flattenEventFields(kase.fields ?? {});
  return processCase(caseId, fields, 'event', logCtx);
};

export const reconcileHandler = async (): Promise<Record<string, unknown>> => {
  const now = Date.now();
  const since = new Date(now - RECONCILE_LOOKBACK_MIN * 60_000);
  const until = new Date(now - RECONCILE_MIN_AGE_SEC * 1000);

  // Phase 1: decided cases whose event never produced a callback.
  const summary: Record<string, number> = { scanned: 0, called: 0, skipped: 0, failed: 0, errors: 0 };
  for await (const [caseId, fields] of searchDecidedCases(since, until)) {
    summary.scanned += 1;
    try {
      const res = await processCase(caseId, fields, 'reconciler', { caseId });
      summary[res.outcome] = (summary[res.outcome] ?? 0) + 1;
    } catch (err) {
      // Keep sweeping; one bad case must not block the rest.
      summary.errors += 1;
      console.error(JSON.stringify({ msg: 'reconcile failed', caseId }), err);
    }
  }

  // Phase 2: callbacks already placed. Did a person actually take the call?
  const followups: Record<string, number> = {};
  for await (const item of openLedgerItems()) {
    let outcome: string;
    try {
      outcome = await followUp(item);
    } catch (err) {
      outcome = 'error';
      summary.errors += 1;
      console.error(JSON.stringify({ msg: 'follow-up failed', caseId: item.caseId }), err);
    }
    followups[outcome] = (followups[outcome] ?? 0) + 1;
  }

  console.log(JSON.stringify({ msg: 'reconcile complete', ...summary, followups }));
  if (summary.errors) {
    // Surface in the Lambda Errors metric while still having processed the others.
    throw new Error(`reconciler finished with ${summary.errors} error(s)`);
  }
  return { ...summary, followups };
};

// ---------------------------------------------------------------------------
// Core logic
// ---------------------------------------------------------------------------
async function processCase(caseId: string, fields: Fields, source: string, ctx: Record<string, unknown>): Promise<Result> {
  const decision = fields[APPROVAL_STATUS_FIELD];
  const logCtx = { ...ctx, source, decision };

  if (!decision || !DECISION_VALUES.has(decision)) return result('skipped', 'approvalStatus is not a final decision', logCtx);
  if ((fields.status ?? 'open') !== 'open') return result('skipped', 'case is not open', logCtx);
  if (fields[HOLD_OUTCOME_FIELD] === LIVE_RESUMED_VALUE) {
    return result('skipped', 'decision already delivered live on the original call', logCtx);
  }

  const inbound = await findInboundContact(caseId);
  if (inbound && !inbound.DisconnectTimestamp) {
    // Caller is still on the original call; the inbound flow's Wait block picks the
    // decision up live. If they hang up before that, the reconciler catches the case.
    return result('skipped', 'caller still connected on original contact', logCtx);
  }

  const phone = resolvePhone(fields, inbound);
  if (!phone) {
    await recordTerminal(caseId, 'FAILED_NO_NUMBER', decision);
    return result('failed', 'no valid E.164 callback number', logCtx);
  }
  if (!allowed(phone)) {
    await recordTerminal(caseId, 'BLOCKED_DESTINATION', decision);
    return result('failed', 'destination prefix not allowed', logCtx);
  }

  if (!(await claim(caseId, decision, source))) {
    return result('skipped', 'duplicate: callback already claimed or placed', logCtx);
  }

  const attributes = buildAttributes(caseId, decision, fields, inbound);
  let contactId: string;
  try {
    contactId = await dial(caseId, decision, phone, attributes, 1);
  } catch (err) {
    // Release the claim so an EventBridge retry or the reconciler can try again.
    await release(caseId);
    console.error(JSON.stringify({ msg: 'StartOutboundVoiceContact failed', ...logCtx }), err);
    throw err;
  }

  await markCalled(caseId, contactId, 1);
  return result('called', 'outbound callback started', { ...logCtx, attempt: 1, contactId, to: mask(phone) });
}

/** Decide what to do with a placed callback: done, wait, retry, or give up. */
async function followUp(item: LedgerItem): Promise<string> {
  const { caseId, contactId } = item;
  const attempt = Number(item.attempt ?? 1);
  const now = nowSec();

  // Past the hard stop: never act on it again (the scan filters these too).
  if (Number(item.expireAt ?? 0) <= now) return 'expired';

  if (item.status === 'IN_PROGRESS') {
    // A retry claim left behind by a crashed invocation: put it back to CALLED so the
    // next sweep re-evaluates it.
    if (contactId && Number(item.leaseExpiresAt ?? 0) < now) {
      await unclaimRetry(caseId);
      return 'stale_claim_reset';
    }
    return 'claim_in_progress';
  }
  if (!contactId) return 'no_contact';

  const contact = (await connect.send(new DescribeContactCommand({ InstanceId: INSTANCE_ID, ContactId: contactId }))).Contact;
  if (!contact?.DisconnectTimestamp) return 'call_in_progress';

  const attrs =
    (await connect.send(new GetContactAttributesCommand({ InstanceId: INSTANCE_ID, InitialContactId: contactId }))).Attributes ??
    {};
  if (attrs[REACHED_ATTRIBUTE] === 'true') {
    await setFinal(caseId, contactId, 'REACHED');
    result('reached', 'customer confirmed and heard the decision', { caseId, attempt });
    return 'reached';
  }

  if (attempt >= MAX_CALL_ATTEMPTS) {
    await setFinal(caseId, contactId, 'NOT_REACHED');
    result('failed', 'customer not reached after max attempts', { caseId, attempt });
    return 'not_reached';
  }

  if (now - Math.floor(contact.DisconnectTimestamp.getTime() / 1000) < RETRY_DELAY_SEC) return 'waiting_to_retry';

  // Re-read the case: it may have been closed, re-decided, or delivered another way.
  const fields = await getCaseFields(caseId);
  const decision = fields?.[APPROVAL_STATUS_FIELD];
  if (
    !fields ||
    fields.status !== 'open' ||
    !decision ||
    !DECISION_VALUES.has(decision) ||
    decision !== item.decision ||
    fields[HOLD_OUTCOME_FIELD] === LIVE_RESUMED_VALUE
  ) {
    await setFinal(caseId, contactId, 'SUPERSEDED');
    result('skipped', 'case changed since the last attempt; not retrying', { caseId });
    return 'superseded';
  }

  const inbound = await findInboundContact(caseId);
  const phone = resolvePhone(fields, inbound);
  if (!phone || !allowed(phone)) {
    await setFinal(caseId, contactId, 'NOT_REACHED');
    return 'not_reached';
  }

  if (!(await claimRetry(caseId, contactId))) return 'duplicate';
  const nextAttempt = attempt + 1;
  let newContact: string;
  try {
    newContact = await dial(caseId, decision, phone, buildAttributes(caseId, decision, fields, inbound), nextAttempt);
  } catch (err) {
    await unclaimRetry(caseId);
    throw err;
  }
  await markCalled(caseId, newContact, nextAttempt);
  result('called', 'retry callback started', { caseId, attempt: nextAttempt, contactId: newContact, to: mask(phone) });
  return 'retried';
}

async function dial(caseId: string, decision: string, phone: string, attributes: Record<string, string>, attempt: number) {
  const res = await connect.send(
    new StartOutboundVoiceContactCommand({
      InstanceId: INSTANCE_ID,
      ContactFlowId: CALLBACK_FLOW_ID,
      DestinationPhoneNumber: phone,
      SourcePhoneNumber: SOURCE_PHONE_NUMBER,
      Attributes: {
        ...attributes,
        callbackAttempt: String(attempt),
        finalAttempt: attempt >= MAX_CALL_ATTEMPTS ? 'true' : 'false',
      },
      // One token per case+attempt, so Connect itself dedupes repeats for 7 days.
      ClientToken: `hitl-callback-${caseId}-${attempt}`,
      Name: 'HITL refund decision callback',
      Description: `Callback ${attempt}/${MAX_CALL_ATTEMPTS} for case ${caseId}: ${decision}`,
    }),
  );
  if (!res.ContactId) throw new Error('StartOutboundVoiceContact returned no ContactId');
  return res.ContactId;
}

// ---------------------------------------------------------------------------
// Connect / Cases helpers
// ---------------------------------------------------------------------------
/** DescribeContact output for the earliest voice contact linked to the case. */
async function findInboundContact(caseId: string): Promise<Contact | undefined> {
  const items: SearchRelatedItemsResponseItem[] = [];
  let nextToken: string | undefined;
  do {
    const page = await cases.send(
      new SearchRelatedItemsCommand({
        domainId: CASES_DOMAIN_ID,
        caseId,
        filters: [{ contact: { channel: ['VOICE'] } }],
        nextToken,
      }),
    );
    items.push(...(page.relatedItems ?? []).filter((i): i is SearchRelatedItemsResponseItem => i?.type === 'Contact'));
    nextToken = page.nextToken;
  } while (nextToken);

  if (items.length === 0) return undefined;
  const first = items.reduce((a, b) => ((a.associationTime ?? 0) <= (b.associationTime ?? 0) ? a : b));
  const contactArn = first.content?.contact?.contactArn;
  if (!contactArn) return undefined;
  const contactId = contactArn.split('/').pop()!;
  try {
    const contact = (await connect.send(new DescribeContactCommand({ InstanceId: INSTANCE_ID, ContactId: contactId }))).Contact;
    // Never treat one of our own callbacks as "the caller".
    return contact?.InitiationMethod === 'INBOUND' ? contact : undefined;
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'DescribeContact failed', contactId }), err);
    return undefined;
  }
}

/** Yields [caseId, flat fields] for open, decided, not-live-resumed cases updated in the window. */
async function* searchDecidedCases(since: Date, until: Date): AsyncGenerator<[string, Fields]> {
  const eq = (id: string, value: string): CaseFilter => ({ field: { equalTo: { id, value: { stringValue: value } } } });
  const filter: CaseFilter = {
    andAll: [
      eq('status', 'open'),
      { orAll: [...DECISION_VALUES].sort().map((v) => eq(APPROVAL_STATUS_FIELD, v)) },
      { not: eq(HOLD_OUTCOME_FIELD, LIVE_RESUMED_VALUE) },
      { field: { greaterThanOrEqualTo: { id: 'last_updated_datetime', value: { stringValue: iso(since) } } } },
      { field: { lessThanOrEqualTo: { id: 'last_updated_datetime', value: { stringValue: iso(until) } } } },
    ],
  };
  let nextToken: string | undefined;
  do {
    const page = await cases.send(
      new SearchCasesCommand({ domainId: CASES_DOMAIN_ID, filter, fields: wantedFields(), maxResults: 25, nextToken }),
    );
    for (const c of page.cases ?? []) {
      if (!c || c.templateId !== CASE_TEMPLATE_ID || !c.caseId) continue;
      yield [c.caseId, Object.fromEntries((c.fields ?? []).map((f) => [f.id, scalar(f.value)]))];
    }
    nextToken = page.nextToken;
  } while (nextToken);
}

function wantedFields() {
  const wanted = new Set(['status', APPROVAL_STATUS_FIELD, HOLD_OUTCOME_FIELD, CALLBACK_NUMBER_FIELD, ...Object.values(ATTRIBUTE_FIELDS)]);
  return [...wanted].sort().map((id) => ({ id }));
}

async function getCaseFields(caseId: string): Promise<Fields | undefined> {
  try {
    const res = await cases.send(new GetCaseCommand({ domainId: CASES_DOMAIN_ID, caseId, fields: wantedFields() }));
    if (res.templateId !== CASE_TEMPLATE_ID) return undefined;
    return Object.fromEntries((res.fields ?? []).map((f) => [f.id, scalar(f.value)]));
  } catch (err) {
    if ((err as Error).name === 'ResourceNotFoundException') return undefined;
    throw err;
  }
}

function resolvePhone(fields: Fields, inbound: Contact | undefined): string | undefined {
  const candidate = (fields[CALLBACK_NUMBER_FIELD] ?? '').replace(/ /g, '');
  if (E164.test(candidate)) return candidate;
  const endpoint = inbound?.CustomerEndpoint;
  if (endpoint?.Type === 'TELEPHONE_NUMBER' && E164.test(endpoint.Address ?? '')) return endpoint.Address;
  return undefined;
}

const allowed = (phone: string) => ALLOWED_PREFIXES.length === 0 || ALLOWED_PREFIXES.some((p) => phone.startsWith(p));

function buildAttributes(caseId: string, decision: string, fields: Fields, inbound: Contact | undefined) {
  const attrs: Record<string, string> = {
    caseId,
    approvalStatus: decision,
    callbackReason: 'refund-decision',
    resumeMode: 'callback',
  };
  if (inbound?.Id) attrs.originalContactId = inbound.Id;
  for (const [name, fieldId] of Object.entries(ATTRIBUTE_FIELDS)) {
    const value = fields[fieldId];
    if (value !== undefined && value !== '') attrs[name] = String(value).slice(0, MAX_ATTR_VALUE_LEN);
  }
  return attrs;
}

// ---------------------------------------------------------------------------
// Ledger (DynamoDB): one item per case
// ---------------------------------------------------------------------------
async function claim(caseId: string, decision: string, source: string): Promise<boolean> {
  const now = nowSec();
  try {
    await ledger.send(
      new PutCommand({
        TableName: LEDGER_TABLE,
        Item: {
          caseId,
          status: 'IN_PROGRESS',
          decision,
          source,
          leaseExpiresAt: now + CLAIM_LEASE_SEC,
          updatedAt: now,
          expireAt: now + LEDGER_TTL_SEC,
        },
        // New case, or a stale claim left behind by a crashed invocation (but never a
        // row past its hard stop).
        ConditionExpression:
          'attribute_not_exists(caseId) OR (#s = :inprog AND leaseExpiresAt < :now AND expireAt > :now)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':inprog': 'IN_PROGRESS', ':now': now },
      }),
    );
    return true;
  } catch (err) {
    if (isCondFail(err)) return false;
    throw err;
  }
}

async function markCalled(caseId: string, contactId: string, attempt: number): Promise<void> {
  await ledger.send(
    new UpdateCommand({
      TableName: LEDGER_TABLE,
      Key: { caseId },
      UpdateExpression:
        'SET #s = :called, contactId = :cid, attempt = :n, updatedAt = :now, ' +
        'contactIds = list_append(if_not_exists(contactIds, :empty), :cids) REMOVE leaseExpiresAt',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':called': 'CALLED',
        ':cid': contactId,
        ':n': attempt,
        ':now': nowSec(),
        ':empty': [],
        ':cids': [contactId],
      },
    }),
  );
}

/** CALLED -> IN_PROGRESS, only if nobody else has moved this case on since we read it. */
async function claimRetry(caseId: string, contactId: string): Promise<boolean> {
  const now = nowSec();
  try {
    await ledger.send(
      new UpdateCommand({
        TableName: LEDGER_TABLE,
        Key: { caseId },
        UpdateExpression: 'SET #s = :inprog, leaseExpiresAt = :lease, updatedAt = :now',
        ConditionExpression: '#s = :called AND contactId = :cid',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':inprog': 'IN_PROGRESS',
          ':called': 'CALLED',
          ':cid': contactId,
          ':lease': now + CLAIM_LEASE_SEC,
          ':now': now,
        },
      }),
    );
    return true;
  } catch (err) {
    if (isCondFail(err)) return false;
    throw err;
  }
}

async function unclaimRetry(caseId: string): Promise<void> {
  try {
    await ledger.send(
      new UpdateCommand({
        TableName: LEDGER_TABLE,
        Key: { caseId },
        UpdateExpression: 'SET #s = :called, updatedAt = :now REMOVE leaseExpiresAt',
        ConditionExpression: '#s = :inprog',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':called': 'CALLED', ':inprog': 'IN_PROGRESS', ':now': nowSec() },
      }),
    );
  } catch (err) {
    console.error(JSON.stringify({ msg: 'failed to reset retry claim (lease will expire)', caseId }), err);
  }
}

/** CALLED -> REACHED / NOT_REACHED / SUPERSEDED. Conditional so a racing retry wins. */
async function setFinal(caseId: string, contactId: string, status: string): Promise<void> {
  try {
    await ledger.send(
      new UpdateCommand({
        TableName: LEDGER_TABLE,
        Key: { caseId },
        UpdateExpression: 'SET #s = :final, updatedAt = :now',
        ConditionExpression: '#s = :called AND contactId = :cid',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':final': status, ':called': 'CALLED', ':cid': contactId, ':now': nowSec() },
      }),
    );
  } catch (err) {
    if (!isCondFail(err)) throw err;
  }
}

/**
 * Ledger rows still in play and not past their hard stop. A scan is fine at demo volume
 * (rows expire via TTL).
 */
async function* openLedgerItems(): AsyncGenerator<LedgerItem> {
  const input: ScanCommandInput = {
    TableName: LEDGER_TABLE,
    FilterExpression: '#s IN (:called, :inprog) AND expireAt > :now',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':called': 'CALLED', ':inprog': 'IN_PROGRESS', ':now': nowSec() },
  };
  do {
    const page = await ledger.send(new ScanCommand(input));
    for (const item of page.Items ?? []) yield item as LedgerItem;
    input.ExclusiveStartKey = page.LastEvaluatedKey;
  } while (input.ExclusiveStartKey);
}

async function release(caseId: string): Promise<void> {
  try {
    await ledger.send(
      new DeleteCommand({
        TableName: LEDGER_TABLE,
        Key: { caseId },
        ConditionExpression: '#s = :inprog',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':inprog': 'IN_PROGRESS' },
      }),
    );
  } catch (err) {
    console.error(JSON.stringify({ msg: 'failed to release claim (lease will expire)', caseId }), err);
  }
}

/** Records a non-retryable outcome once, so the reconciler stops reprocessing the case. */
async function recordTerminal(caseId: string, status: string, decision: string): Promise<void> {
  const now = nowSec();
  try {
    await ledger.send(
      new PutCommand({
        TableName: LEDGER_TABLE,
        Item: { caseId, status, decision, updatedAt: now, expireAt: now + LEDGER_TTL_SEC },
        ConditionExpression: 'attribute_not_exists(caseId)',
      }),
    );
    console.error(JSON.stringify({ msg: 'callback not possible', caseId, status }));
  } catch (err) {
    if (!isCondFail(err)) throw err;
  }
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------
/** Event shape: {"<fieldId>": {"value": {"stringValue": "..."}}} */
const flattenEventFields = (raw: Record<string, { value?: FieldValueUnion }>): Fields =>
  Object.fromEntries(Object.entries(raw).map(([id, body]) => [id, scalar(body?.value)]));

function scalar(value: FieldValueUnion | Record<string, unknown> | undefined): string | undefined {
  const v = (value ?? {}) as Record<string, unknown>;
  if (typeof v.stringValue === 'string') return v.stringValue;
  if (typeof v.doubleValue === 'number') return String(v.doubleValue);
  if (typeof v.booleanValue === 'boolean') return v.booleanValue ? 'true' : 'false';
  if (typeof v.userArnValue === 'string') return v.userArnValue;
  return undefined;
}

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const mask = (phone: string) => phone.slice(0, 4) + '*'.repeat(Math.max(phone.length - 7, 0)) + phone.slice(-3);

function result(outcome: Result['outcome'], reason: string, ctx: Record<string, unknown>): Result {
  const payload = { outcome, reason, ...ctx };
  (outcome === 'failed' ? console.warn : console.log)(JSON.stringify(payload));
  return payload;
}
