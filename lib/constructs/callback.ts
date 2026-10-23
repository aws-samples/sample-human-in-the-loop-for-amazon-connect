// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import {
  Duration,
  Fn,
  RemovalPolicy,
  Stack,
  Validations,
  aws_cases as cases,
  aws_cloudwatch as cloudwatch,
  aws_connect as connect,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_sqs as sqs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CALLBACK, CASE_FIELDS, PROJECT_PREFIX } from '../config';
import { restrictedKeyPolicy } from '../kms';
import { acknowledgeWildcards } from '../nag';
import { CasesModel } from './cases-model';
import { DemoPhoneNumber } from './phone-number';

/**
 * Fixed name for the case decision rule, so the dead-letter key policy can name the rule
 * without referencing it (Key -> Rule -> Queue -> Key would be a dependency cycle).
 */
const CASE_DECISION_RULE_NAME = `${PROJECT_PREFIX}-callback-case-decision`;

export interface CallbackProps {
  readonly instance: connect.CfnInstance;
  /** Instance ARN for IAM resource patterns (a named step 1 output). */
  readonly instanceArnForPolicies: string;
  readonly casesDomain: cases.CfnDomain;
  /** Cases domain ARN for IAM resource patterns (a named step 1 output). */
  readonly domainArnForPolicies: string;
  readonly casesModel: CasesModel;
  readonly outcomeFlow: connect.CfnContactFlow;
  readonly phoneNumber: DemoPhoneNumber;
}

/**
 * Calls the customer back when the decision lands after they have left the call.
 *
 * - CaseDecision Lambda: triggered by the Cases event stream (CASE.UPDATED with a
 *   changed approval decision) and places the callback with StartOutboundVoiceContact.
 * - Reconciler Lambda: every few minutes, catches decisions whose event was missed and
 *   retries callbacks nobody answered (only "pressed 1" counts as reached).
 * - DynamoDB ledger (one item per case) so a customer is never called twice for the
 *   same attempt, plus a dead-letter queue and alarm for failed events.
 */
export class Callback extends Construct {
  constructor(scope: Construct, id: string, props: CallbackProps) {
    super(scope, id);
    const instanceArn = props.instance.attrArn;
    const domainArn = props.casesDomain.attrDomainArn;
    const fieldId = (k: keyof typeof CASE_FIELDS) => props.casesModel.fieldId(k);

    // ------------------------------------------------------------------ State and failure handling
    const ledger = new dynamodb.TableV2(this, 'Ledger', {
      partitionKey: { name: 'caseId', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'expireAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY, // working state only; rows expire after CALLBACK.giveUpAfterHours
    });

    // The dead-letter queue holds failed case events (which can include case field
    // values), so it is encrypted with its own customer managed key. Only transient
    // failures land here, and the queue keeps them for 14 days.
    const caseDecisionRuleArn = Stack.of(this).formatArn({
      service: 'events',
      resource: 'rule',
      resourceName: CASE_DECISION_RULE_NAME,
    });
    const dlqKey = new kms.Key(this, 'DeadLetterKey', {
      description: `${PROJECT_PREFIX} HITL callback dead-letter queue encryption`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.DESTROY,
      policy: restrictedKeyPolicy(),
    });
    // EventBridge sends undeliverable events from the case decision rule (the only rule
    // with a dead-letter queue) and needs the key to do it.
    dlqKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'EventBridgeDeadLetter',
        principals: [new iam.ServicePrincipal('events.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: ['*'],
        conditions: { ArnEquals: { 'aws:SourceArn': caseDecisionRuleArn } },
      }),
    );

    const dlq = new sqs.Queue(this, 'DeadLetterQueue', {
      encryption: sqs.QueueEncryption.KMS,
      encryptionMasterKey: dlqKey,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    Validations.of(dlq).acknowledge({
      id: 'AwsSolutions-SQS3',
      reason:
        'cdk-nag only treats a queue as a dead-letter queue when another SQS queue names it in a redrive policy. This queue is the dead-letter target of the CaseDecisionRule EventBridge target (DeadLetterConfig) and the asynchronous on-failure destination of the CaseDecision Lambda, neither of which is an SQS redrive policy. It is the end of the failure path, so it needs no dead-letter queue of its own; DeadLetterAlarm fires when anything lands in it.',
    });
    // The alarm reads the AWS/SQS metric SQS publishes, so it needs no queue or key access.
    dlq
      .metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5), statistic: 'Maximum' })
      .createAlarm(this, 'DeadLetterAlarm', {
        alarmDescription: 'A HITL callback event failed or was undeliverable. Inspect the dead-letter queue.',
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });

    // ------------------------------------------------------------------ Permissions
    const eventLogs = new logs.LogGroup(this, 'CaseDecisionLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const reconcilerLogs = new logs.LogGroup(this, 'ReconcilerLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'HITL callback: read cases, place outbound calls, track attempts',
      inlinePolicies: {
        callback: new iam.PolicyDocument({
          statements: [
            // The call creates the contact, so its ID is unknown: contacts in this instance.
            // Everything else is named: the instance, the outcome flow the call runs and
            // the caller-ID number, in both ARN forms Connect accepts (phone-number/<id>
            // and the legacy instance/<iid>/phone-number/<id>). The call sets no queue.
            new iam.PolicyStatement({
              sid: 'PlaceCallback',
              actions: ['connect:StartOutboundVoiceContact'],
              resources: [
                instanceArn,
                `${props.instanceArnForPolicies}/contact/*`,
                props.outcomeFlow.attrContactFlowArn,
                props.phoneNumber.phoneNumber.attrPhoneNumberArn,
                `${props.instanceArnForPolicies}/phone-number/${Fn.select(1, Fn.split('/', props.phoneNumber.phoneNumber.attrPhoneNumberArn))}`,
              ],
            }),
            new iam.PolicyStatement({
              sid: 'InspectContacts',
              actions: ['connect:DescribeContact', 'connect:GetContactAttributes'],
              resources: [`${props.instanceArnForPolicies}/contact/*`],
            }),
            new iam.PolicyStatement({
              sid: 'ReadCases',
              actions: ['cases:GetCase', 'cases:SearchCases', 'cases:SearchRelatedItems'],
              resources: [domainArn, `${props.domainArnForPolicies}/*`],
            }),
            new iam.PolicyStatement({
              sid: 'Ledger',
              actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Scan'],
              resources: [ledger.tableArn],
            }),
            new iam.PolicyStatement({
              sid: 'Logs',
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [eventLogs.logGroupArn, reconcilerLogs.logGroupArn],
            }),
            // Lambda sends failed asynchronous events to the dead-letter queue with this role.
            new iam.PolicyStatement({
              sid: 'DeadLetter',
              actions: ['sqs:SendMessage'],
              resources: [dlq.queueArn],
            }),
            new iam.PolicyStatement({
              sid: 'DeadLetterKey',
              actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
              resources: [dlqKey.keyArn],
            }),
          ],
        }),
      },
    });
    acknowledgeWildcards(
      role,
      'Contact IDs are created at run time (StartOutboundVoiceContact creates the contact; DescribeContact and ' +
        'GetContactAttributes read it), so contacts in this one Connect instance are allowed with <instance>/contact/*; ' +
        'the instance, outcome flow and caller-ID number are named explicitly. Case IDs are also created at run time, ' +
        'and GetCase authorizes each requested field, so this one Cases domain\'s sub-resources are allowed with <domain>/*.',
    );

    // ------------------------------------------------------------------ Lambdas
    const environment: Record<string, string> = {
      CONNECT_INSTANCE_ID: props.instance.attrId,
      CALLBACK_CONTACT_FLOW_ID: Fn.select(3, Fn.split('/', props.outcomeFlow.attrContactFlowArn)),
      SOURCE_PHONE_NUMBER: props.phoneNumber.address,
      CASES_DOMAIN_ID: props.casesDomain.attrDomainId,
      CASE_TEMPLATE_ID: props.casesModel.template.attrTemplateId,
      APPROVAL_STATUS_FIELD_ID: fieldId('approvalStatus'),
      HOLD_OUTCOME_FIELD_ID: fieldId('holdOutcome'),
      CALLBACK_NUMBER_FIELD_ID: fieldId('callbackNumber'),
      // Contact attribute name -> case field ID, passed to the callback flow.
      ATTRIBUTE_FIELDS_JSON: Stack.of(this).toJsonString({
        approvedAmount: fieldId('approvedAmount'),
        adjustment: fieldId('adjustment'),
        currentAmount: fieldId('currentAmount'),
        expectedAmount: fieldId('expectedAmount'),
        reason: fieldId('reason'),
        conversationSummary: fieldId('conversationSummary'),
      }),
      DECISION_VALUES: 'approved,rejected,partial',
      LIVE_RESUMED_VALUE: 'resumed',
      ALLOWED_DESTINATION_PREFIXES: CALLBACK.allowedDestinationPrefixes.join(','),
      RECONCILE_LOOKBACK_MINUTES: String(CALLBACK.reconcileLookbackMinutes),
      MAX_CALL_ATTEMPTS: String(CALLBACK.maxCallAttempts),
      RETRY_DELAY_MINUTES: String(CALLBACK.retryDelayMinutes),
      REACHED_ATTRIBUTE: 'callbackReached',
      LEDGER_TTL_HOURS: String(CALLBACK.giveUpAfterHours),
      LEDGER_TABLE_NAME: ledger.tableName,
    };
    const fn = (fnId: string, handler: string, description: string, logGroup: logs.LogGroup, timeout: Duration) =>
      new nodejs.NodejsFunction(this, fnId, {
        description,
        entry: join(__dirname, '../../lambda/callback/index.ts'),
        handler,
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 256,
        timeout,
        role,
        logGroup,
        environment,
        bundling: { minify: true, sourceMap: false },
      });

    const caseDecision = fn(
      'CaseDecisionFunction',
      'eventHandler',
      'Calls the customer back when a HITL refund case gets a decision',
      eventLogs,
      Duration.seconds(30),
    );
    // Not SqsDestination: its grant adds kms:ReEncrypt* and kms:GenerateDataKey* to the
    // role. The role's DeadLetter and DeadLetterKey statements allow exactly what's needed.
    const deadLetterDestination: lambda.IDestination = { bind: () => ({ destination: dlq.queueArn }) };
    caseDecision.configureAsyncInvoke({
      retryAttempts: 2,
      maxEventAge: Duration.hours(1),
      onFailure: deadLetterDestination,
    });

    const reconciler = fn(
      'ReconcilerFunction',
      'reconcileHandler',
      'Sweeps recently decided HITL cases and retries callbacks nobody answered',
      reconcilerLogs,
      Duration.minutes(2),
    );
    (reconciler.node.defaultChild as lambda.CfnFunction).reservedConcurrentExecutions = 1;

    // ------------------------------------------------------------------ Triggers
    new events.Rule(this, 'CaseDecisionRule', {
      ruleName: CASE_DECISION_RULE_NAME,
      description: 'HITL refund case: approval decision changed',
      eventPattern: {
        source: ['aws.cases'],
        detailType: ['Amazon Connect Cases Change'],
        resources: [domainArn],
        detail: {
          eventType: ['CASE.UPDATED'],
          changedFieldIds: [fieldId('approvalStatus')],
          case: { templateId: [props.casesModel.template.attrTemplateId] },
        },
      },
      targets: [
        new targets.LambdaFunction(caseDecision, {
          deadLetterQueue: dlq,
          retryAttempts: 20,
          maxEventAge: Duration.hours(1),
        }),
      ],
    });

    new events.Rule(this, 'ReconcilerSchedule', {
      description: 'HITL callback reconciler sweep',
      schedule: events.Schedule.rate(Duration.minutes(CALLBACK.reconcileScheduleMinutes)),
      targets: [new targets.LambdaFunction(reconciler, { retryAttempts: 0 })],
    });
  }
}
