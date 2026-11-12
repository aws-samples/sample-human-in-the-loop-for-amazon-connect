// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Shared names and settings for the HITL refund approval demo.
 *
 * Change PROJECT_PREFIX to run a second, independent copy in the same account.
 */
export const PROJECT_PREFIX = 'connect-hitl-demo';

/** CloudFormation stack name. */
export const STACK_NAME = 'ConnectHitlDemo';

/**
 * Region to deploy to. This is the only place the region is set: your AWS profile's
 * region does not override it. Amazon Connect, Cases and Agentic CX Designer must all
 * be available here. See README "Before you deploy".
 */
export const REGION = 'eu-west-2';

/** Approval routing: hours, queue, routing profile, security profile, approver user. */
export const ROUTING = {
  hoursOfOperationName: 'HITL-Always-Open',
  timeZone: 'Europe/London',
  approvalsQueueName: 'HITL-Billing-Approvals',
  approversRoutingProfileName: 'HITL-Approvers',
  approverSecurityProfileName: 'HITL-Approver',
  approverUsername: 'hitl.approver',
  /** Approval tasks an approver can hold at once. */
  taskConcurrency: 1,
} as const;

/**
 * Named admin user. Agentic CX Designer's workspace pages need a signed-in Connect
 * user (not emergency access). Uses the instance's default profiles, found by name.
 */
export const ADMIN = {
  username: 'hitl.admin',
  securityProfileName: 'Admin',
  routingProfileName: 'Basic Routing Profile',
} as const;

/**
 * Cases data model.
 *
 * `key` is the stable identifier used in flows, contact attributes and code.
 * `name` is the label approvers see. Option `value`s are what flows and code compare
 * against; option `name`s are labels.
 */
export interface CaseFieldDef {
  readonly key: string;
  readonly name: string;
  readonly type: 'Number' | 'Text' | 'SingleSelect';
  readonly description: string;
  readonly multiline?: boolean;
  readonly options?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export const CASE_FIELDS = {
  approvalStatus: {
    key: 'approvalStatus',
    name: 'Approval decision',
    type: 'SingleSelect',
    description: 'Set to Approved, Partially approved or Rejected. Saving releases the waiting caller.',
    options: [
      { name: 'Pending', value: 'pending' },
      { name: 'Approved', value: 'approved' },
      { name: 'Partially approved', value: 'partial' },
      { name: 'Rejected', value: 'rejected' },
    ],
  },
  approvedAmount: {
    key: 'approvedAmount',
    name: 'Approved credit (£)',
    type: 'Number',
    description: 'Credit to apply. Required when the decision is Approved or Partially approved.',
  },
  adjustment: {
    key: 'adjustment',
    name: 'Requested credit (£)',
    type: 'Number',
    description: 'Credit the customer is asking for (current bill minus expected bill).',
  },
  currentAmount: {
    key: 'currentAmount',
    name: 'Current bill (£)',
    type: 'Number',
    description: 'Amount on the disputed bill.',
  },
  expectedAmount: {
    key: 'expectedAmount',
    name: 'Expected bill (£)',
    type: 'Number',
    description: 'Amount the customer expected to pay.',
  },
  reason: {
    key: 'reason',
    name: 'Dispute reason',
    type: 'Text',
    description: 'Why the customer disputes the bill, as captured by the AI agent.',
    multiline: true,
  },
  conversationSummary: {
    key: 'conversationSummary',
    name: 'AI conversation summary',
    type: 'Text',
    description: 'Summary written by the AI agent before escalating.',
    multiline: true,
  },
  holdOutcome: {
    key: 'holdOutcome',
    name: 'Customer status',
    type: 'SingleSelect',
    description: 'Set by the contact flow: whether the caller is waiting, has resumed, or will get a callback.',
    options: [
      { name: 'Waiting on the line', value: 'holding' },
      { name: 'Resumed with AI agent', value: 'resumed' },
      { name: 'Callback when decided', value: 'timeout' },
    ],
  },
  callbackNumber: {
    key: 'callbackNumber',
    name: 'Callback number',
    type: 'Text',
    description: 'Number the caller rang from; used for the callback if they leave the call.',
  },
} as const satisfies Record<string, CaseFieldDef>;

export type CaseFieldKey = keyof typeof CASE_FIELDS;

export const CASES = {
  templateName: 'HITL Refund Approval',
  layoutName: 'HITL Refund Approval',
  /** System fields always sent with case events, in addition to every custom field. */
  eventSystemFields: ['status', 'last_updated_datetime', 'customer_id'],
} as const;

/** Secrets Manager secret holding the Agentic CX Designer API key (created manually, see README). */
export const ACXD_API_KEY_SECRET_NAME = `${PROJECT_PREFIX}/acxd-api-key`;

/** Agentic CX Designer workspace and application, created manually on first use (see README). Found by name at deploy time. */
export const ACXD_WORKSPACE_NAME = 'hitl-workspace';
export const ACXD_APPLICATION_NAME = 'hitl-app';
/** Locale for the app and every flow. Must match the voice channel or calls fail with "No Channel Is Published For Locale". */
export const ACXD_LOCALE = 'en-GB';

// ---------------------------------------------------------------------------
// Step 3: AI agent, contact flows, phone number and callback (ConnectHitlDemoAgent)
// ---------------------------------------------------------------------------

/** CloudFormation stack name for step 3. */
export const AGENT_STACK_NAME = 'ConnectHitlDemoAgent';

/** Agentic CX Designer deployment: the flow, its context variables and the environment. */
export const ACXD = {
  flowId: 'HITLmain',
  environment: 'production',
  contextVariables: [
    'accountId',
    'currentAmount',
    'expectedAmount',
    'adjustment',
    'reason',
    'customerIntent',
    'conversationSummary',
    'approvalStatus',
    'approvedAmount',
    'caseId',
    'resumeMode',
  ],
} as const;

/** Contact flow names. */
export const FLOWS = {
  inbound: 'HITL-Refund-Inbound',
  approvalTask: 'HITL-Approval-Task',
  outcome: 'HITL-Refund-Outcome',
} as const;

/** Voice used in every flow (Amazon Connect agentic voice). Language is ACXD_LOCALE. */
export const VOICE = { name: 'AMY', engine: 'connect:agentic' } as const;

/** Default Connect prompt played while the caller holds. */
export const HOLD_MUSIC_PROMPT = 'Music_Pop_ThrowYourselfInFrontOfIt_Inst.wav';

/** Phone number claimed for inbound calls and as the callback caller ID. */
export const PHONE_NUMBER = { countryCode: 'GB', type: 'DID' } as const;

/** Callback when the decision lands after the caller has left. */
export const CALLBACK = {
  /** Only numbers starting with one of these are ever dialled (wrong-number / toll-fraud guard). */
  allowedDestinationPrefixes: ['+44'],
  /** Total attempts per case, including the first call. */
  maxCallAttempts: 3,
  /** Minimum gap between a missed callback and the next attempt. */
  retryDelayMinutes: 10,
  /** How often the reconciler sweeps for missed events and retries. */
  reconcileScheduleMinutes: 5,
  /** Only cases updated within this window are swept. */
  reconcileLookbackMinutes: 60,
  /**
   * Hard stop: a case's callback record expires this long after the first attempt.
   * After that nothing more is tried, even if the case stalls, and DynamoDB TTL deletes
   * the record.
   */
  giveUpAfterHours: 24,
} as const;

/** Tags applied to every resource. */
export const TAGS: Record<string, string> = {
  Project: PROJECT_PREFIX,
  Purpose: 'hitl-refund-approval-demo',
};

// ---------------------------------------------------------------------------
// Optional chat variant (ConnectHitlChat). Deploy with `-c chat=true`; see README "Chat variant".
// ---------------------------------------------------------------------------

/** CloudFormation stack name for the chat variant. */
export const CHAT_STACK_NAME = 'ConnectHitlChat';

/**
 * Chat variant: same approver and Billing Approvals queue as voice. The decision is recorded on the
 * task (task template fields) rather than on a case, and the chat resumes on the task-completed event.
 */
export const CHAT = {
  /** Agentic CX Designer application for chat, created by hand like hitl-app (README step 2). */
  acxdApplicationName: 'hitl-chat-app',
  flowId: 'HITLchat',
  /**
   * Context variables the chat AI agent uses (at most 10 per Agentic CX block). The request (summary,
   * proposedAction) leaves the block on its Default exit with reviewNeeded=true; the decision comes back
   * in on the resume block.
   */
  contextVariables: ['summary', 'proposedAction', 'reviewNeeded', 'handoff', 'resumeMode', 'decision', 'note'],
  inboundFlowName: 'HITL-Chat-Inbound',
  approvalTaskFlowName: 'HITL-Chat-Approval-Task',
  taskTemplateName: 'HITL Chat Approval',
  /** Task template fields the approver sets. The resume function reads them by these names. */
  decisionField: 'Decision',
  noteField: 'Note',
  /** Contact tag on every approval task this variant creates. The task-completed rule matches on it. */
  taskTag: { key: 'hitl-approval', value: 'chat' },
  /** Queue a chat goes to when the approver chooses Take over. Assign it to a chat routing profile. */
  handoffQueueName: 'HITL-Chat-Handoff',
  /** Decision field options on the task template. take_over hands the chat to a person. */
  decisions: ['approve', 'deny', 'guidance', 'take_over'],
  /** How long the chat waits for the approver before telling the customer it's taking longer. */
  waitSeconds: 900,
  /** Chat state in DynamoDB (request, decision, task claim) expires after this. */
  stateTtlHours: 24,
} as const;
