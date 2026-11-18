// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import {
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  aws_connect as connect,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CHAT } from '../config';
import { acknowledgeWildcards } from '../nag';
import { AcxdApp } from './acxd-app';
import { render } from './contact-flows';

/** The Connect instance the chat variant runs on (step 1's, or an existing one). */
export interface ChatInstance {
  readonly instanceId: string;
  readonly instanceArn: string;
}

export interface ChatBackendProps {
  readonly instance: ChatInstance;
  /** Instance ARN for IAM resource patterns (a named step 1 output). */
  readonly instanceArnForPolicies: string;
}

/**
 * The chat variant's functions and state (lambda/chat/index.ts).
 *
 * - CreateTask: invoked by the inbound flow when the AI agent asks for review, creates and tags the approval task.
 * - Resume: on the task-completed contact event, posts the decision into the chat.
 * - DynamoDB table: the once-only claim per task. The request and decision themselves live in the
 *   chat's contact attributes, as in voice.
 *
 * No public endpoint: the sample web page is served locally and starts chats with your own AWS
 * credentials (scripts/serve-chat.mjs).
 */
export class ChatBackend extends Construct {
  public readonly createTask: nodejs.NodejsFunction;

  constructor(scope: Construct, id: string, props: ChatBackendProps) {
    super(scope, id);
    const instanceArn = props.instance.instanceArn;
    const contacts = `${props.instanceArnForPolicies}/contact/*`;

    const table = new dynamodb.TableV2(this, 'State', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expireAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY, // working state only; items expire after CHAT.stateTtlHours
    });

    const environment: Record<string, string> = {
      CONNECT_INSTANCE_ID: props.instance.instanceId,
      TABLE_NAME: table.tableName,
      STATE_TTL_HOURS: String(CHAT.stateTtlHours),
      DECISIONS: CHAT.decisions.join(','),
      DECISION_FIELD: CHAT.decisionField,
      NOTE_FIELD: CHAT.noteField,
      TASK_TAG_KEY: CHAT.taskTag.key,
      TASK_TAG_VALUE: CHAT.taskTag.value,
    };
    const fn = (fnId: string, handler: string, description: string, statements: iam.PolicyStatement[], extra: Record<string, string> = {}) => {
      const logGroup = new logs.LogGroup(this, `${fnId}Logs`, {
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const role = new iam.Role(this, `${fnId}Role`, {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        description: `HITL chat: ${description}`,
        inlinePolicies: {
          [fnId]: new iam.PolicyDocument({
            statements: [
              ...statements,
              new iam.PolicyStatement({ sid: 'Logs', actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.logGroupArn] }),
            ],
          }),
        },
      });
      return new nodejs.NodejsFunction(this, fnId, {
        description,
        entry: join(__dirname, '../../lambda/chat/index.ts'),
        handler,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout: Duration.seconds(10),
        role,
        logGroup,
        environment: { ...environment, ...extra },
        bundling: { minify: true, sourceMap: false },
      });
    };
    const tableAccess = (sid: string, actions: string[]) =>
      new iam.PolicyStatement({ sid, actions: actions.map((a) => `dynamodb:${a}`), resources: [table.tableArn] });

    // ------------------------------------------------------------------ Approval task
    // TASK_TEMPLATE_ID and the template/flow ARNs are added by ChatFlows (the template is created later).
    this.createTask = fn('CreateTask', 'createTaskHandler', 'Creates the HITL chat approval task from the task template', []);
    this.createTask.addPermission('ConnectInvoke', {
      principal: new iam.ServicePrincipal('connect.amazonaws.com'),
      sourceArn: instanceArn,
      sourceAccount: Stack.of(this).account,
    });

    // ------------------------------------------------------------------ Resume on task completed
    const resume = fn('Resume', 'resumeHandler', 'Posts the approver decision into the waiting HITL chat', [
      tableAccess('State', ['PutItem']),
      new iam.PolicyStatement({
        sid: 'ResumeChat',
        actions: [
          'connect:ListContactReferences',
          'connect:DescribeContact',
          'connect:GetContactAttributes',
          'connect:UpdateContactAttributes',
          'connect:CreateParticipant',
        ],
        resources: [contacts],
      }),
      // The Amazon Connect Participant Service authorizes with the participant and connection
      // tokens; it has no resource-level permissions.
      new iam.PolicyStatement({
        sid: 'PostDecision',
        actions: ['connectparticipant:CreateParticipantConnection', 'connectparticipant:SendMessage', 'connectparticipant:DisconnectParticipant'],
        resources: ['*'],
      }),
    ]);
    resume.configureAsyncInvoke({ retryAttempts: 2, maxEventAge: Duration.hours(1) });
    new events.Rule(this, 'TaskCompletedRule', {
      description: 'HITL chat: an approval task was completed',
      eventPattern: {
        source: ['aws.connect'],
        detailType: ['Amazon Connect Contact Event'],
        // Only tasks the create-task function tagged, not every task in the instance.
        detail: {
          eventType: ['COMPLETED'],
          channel: ['TASK'],
          instanceArn: [instanceArn],
          tags: { [CHAT.taskTag.key]: [CHAT.taskTag.value] },
        },
      },
      targets: [new targets.LambdaFunction(resume, { retryAttempts: 20, maxEventAge: Duration.hours(1) })],
    });

    acknowledgeWildcards(
      this,
      'Contact IDs are created at run time (the chat, and the task StartTaskContact creates), so contacts in this one ' +
        'Connect instance are allowed with <instance>/contact/*. The Amazon Connect Participant Service has no ' +
        'resource-level permissions, so its three actions need Resource "*"; it authorizes each call with the ' +
        'participant or connection token.',
    );
  }
}

export interface ChatFlowsProps {
  readonly instance: ChatInstance;
  readonly instanceArnForPolicies: string;
  /** Billing Approvals queue from step 1, shared with voice. */
  readonly approvalsQueueArn: string;
  /** Hours for the handoff queue this construct creates (step 1's 24/7 hours). */
  readonly hoursOfOperationArn?: string;
  /** An existing queue for chats a person takes over, instead of creating HITL-Chat-Handoff. */
  readonly handoffQueueArn?: string;
  readonly acxd: AcxdApp;
  readonly backend: ChatBackend;
}

/**
 * The chat contact flows, approval task template and handoff queue (templates in lib/chat/flows/).
 *
 * - HITL-Chat-Inbound: AI agent -> on a review request, create the task and hold the chat in a Wait
 *   block -> on the decision, resume the AI agent (or hand the chat to a person)
 * - HITL-Chat-Approval-Task: routes the task to the Billing Approvals queue
 * - HITL Chat Approval task template: the Decision and Note fields the approver sets
 */
export class ChatFlows extends Construct {
  public readonly inbound: connect.CfnContactFlow;
  public readonly taskTemplate: connect.CfnTaskTemplate;
  public readonly handoffQueueArn: string;

  constructor(scope: Construct, id: string, props: ChatFlowsProps) {
    super(scope, id);
    const instanceArn = props.instance.instanceArn;
    const { backend } = props;

    if (!props.handoffQueueArn && !props.hoursOfOperationArn) throw new Error('ChatFlows: give handoffQueueArn or hoursOfOperationArn');
    this.handoffQueueArn =
      props.handoffQueueArn ??
      new connect.CfnQueue(this, 'HandoffQueue', {
        instanceArn,
        name: CHAT.handoffQueueName,
        description: 'HITL chats the approver handed to a person (Take over)',
        hoursOfOperationArn: props.hoursOfOperationArn!,
      }).attrQueueArn;

    // Connect only invokes Lambda functions associated with the instance.
    new connect.CfnIntegrationAssociation(this, 'CreateTaskAssociation', {
      instanceId: instanceArn,
      integrationType: 'LAMBDA_FUNCTION',
      integrationArn: backend.createTask.functionArn,
    });

    const flow = (flowId: string, name: string, description: string, file: string, values: Record<string, string>) =>
      new connect.CfnContactFlow(this, flowId, {
        instanceArn,
        name,
        description,
        type: 'CONTACT_FLOW',
        state: 'ACTIVE',
        content: render(file, values, '../chat/flows'),
      });

    const approvalTask = flow(
      'ApprovalTaskFlow',
      CHAT.approvalTaskFlowName,
      'Routes the chat approval task to the approvals queue',
      'chat-approval-task.json',
      { ApprovalsQueueArn: props.approvalsQueueArn },
    );

    this.taskTemplate = new connect.CfnTaskTemplate(this, 'TaskTemplate', {
      instanceArn,
      name: CHAT.taskTemplateName,
      description: 'Approver decision on a credit the chat AI agent proposed',
      status: 'ACTIVE',
      contactFlowArn: approvalTask.attrContactFlowArn,
      fields: [
        { id: { name: 'Name' }, type: 'NAME' },
        { id: { name: 'Description' }, type: 'DESCRIPTION' },
        {
          id: { name: CHAT.decisionField },
          type: 'SINGLE_SELECT',
          description: 'approve or deny: the specialist team\'s decision, posted to the customer. guidance: the AI agent explains the outcome from your note. take_over: a person takes the chat.',
          singleSelectOptions: [...CHAT.decisions],
        },
        { id: { name: CHAT.noteField }, type: 'TEXT_AREA', description: 'For the AI agent: details it can use in follow-up answers, or your guidance' },
      ],
      // The request comes from the AI agent, so the approver can't edit its description. Connect needs at
      // least one required field, and a required field can't be read-only without a default, so Name
      // (always set by the create-task function) is required rather than read-only.
      // (Constraints is untyped JSON in CloudFormation, so its keys are PascalCase.)
      constraints: { RequiredFields: [{ Id: { Name: 'Name' } }], ReadOnlyFields: [{ Id: { Name: 'Description' } }] },
      // Explicitly empty: the CloudFormation handler fails on update ("defaults is null") without it.
      defaults: [],
    });

    this.inbound = flow(
      'InboundFlow',
      CHAT.inboundFlowName,
      'Chat: AI agent, then approval task, hold in the chat, resume with the decision',
      'chat-inbound.json',
      {
        AcxdWorkspaceId: props.acxd.workspaceId,
        AcxdApplicationId: props.acxd.applicationId,
        AcxdAlias: props.acxd.deploymentAlias,
        CreateTaskFunctionArn: backend.createTask.functionArn,
        HandoffQueueArn: this.handoffQueueArn,
        WaitSeconds: String(waitSeconds(this)),
      },
    );

    // Wire the create-task function to what was just created.
    backend.createTask.addEnvironment('TASK_TEMPLATE_ID', Fn.select(3, Fn.split('/', this.taskTemplate.attrArn)));
    backend.createTask.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'CreateTask',
        actions: ['connect:StartTaskContact', 'connect:TagContact'],
        // With a task template, StartTaskContact authorizes against <instance>/contact-flow/* (the
        // template names the flow), not the flow's own ARN.
        resources: [
          instanceArn,
          `${props.instanceArnForPolicies}/contact/*`,
          `${props.instanceArnForPolicies}/contact-flow/*`,
          this.taskTemplate.attrArn,
        ],
      }),
    );
    // Only the policy added here (the roles' inline policies are acknowledged by ChatBackend).
    acknowledgeWildcards(
      backend.createTask.role!.node.findChild('DefaultPolicy'),
      'StartTaskContact creates the task, so its contact ID is unknown: contacts in this one Connect instance are ' +
        'allowed with <instance>/contact/*. With a task template it authorizes against <instance>/contact-flow/* ' +
        '(observed: AccessDenied on that exact resource), because the template, not the caller, names the flow. ' +
        'The instance and task template are named explicitly.',
    );
  }
}

/** CHAT.waitSeconds, or `-c chatWaitSeconds=<n>` (60 or more) to try the timeout path without waiting 15 minutes. */
function waitSeconds(scope: Construct): number {
  const v = scope.node.tryGetContext('chatWaitSeconds');
  if (v === undefined) return CHAT.waitSeconds;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 60) throw new Error(`chatWaitSeconds must be a whole number of seconds, 60 or more (got ${v})`);
  return n;
}
