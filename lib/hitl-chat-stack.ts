// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { CfnOutput, Fn, Stack, StackProps, Token } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CHAT } from './config';
import { AcxdApp } from './constructs/acxd-app';
import { ChatBackend, ChatFlows } from './constructs/chat-approval';
import { HitlDemoStack } from './hitl-demo-stack';

export interface HitlChatStackProps extends StackProps {
  /** The step 1 stack: instance, approver and Billing Approvals queue. */
  readonly contactCenter: HitlDemoStack;
}

/**
 * Optional chat variant (deploy with `-c chat=true`, after step 3 or instead of it).
 *
 * Same approver and Billing Approvals queue as voice. The decision is recorded on the task, in
 * task template fields, and the chat resumes on the task-completed event:
 *
 * - Pause: the AI agent sets the request details as context variables (as the voice escalation
 *   does) and ends its turn, so the Agentic CX block exits through Default with them. Not an
 *   escalate node: in chat an escalated session exits Escalation again right after re-entry.
 *   The flow saves the details as contact attributes,
 *   creates the task and holds the chat in a Wait block.
 * - Decision: when the approver completes the task, EventBridge invokes the resume function. It
 *   reads the decision from the task, posts it into the chat as a custom bot participant, and
 *   leaves, which releases the Wait.
 * - Resume: the flow re-enters the block with the decision and note as context variables, as in
 *   voice. The web page sends a hidden choice, which starts the block without the customer typing.
 *
 * Needs a second Agentic CX Designer application, `hitl-chat-app`, in the same workspace (README).
 */
export class HitlChatStack extends Stack {
  constructor(scope: Construct, id: string, props: HitlChatStackProps) {
    super(scope, id, props);
    const contactCenter = props.contactCenter;
    const { foundation, routing } = contactCenter;
    this.addStackDependency(contactCenter);

    const instance = { instanceId: foundation.instance.attrId, instanceArn: foundation.instance.attrArn };
    // Named step 1 output, read with Fn::GetStackOutput, for IAM resource patterns (as in step 3).
    const instanceArnForPolicies = Token.asString({
      'Fn::GetStackOutput': { StackName: contactCenter.stackName, Region: contactCenter.region, OutputName: 'InstanceArn' },
    });

    // Functions, state, and the task-completed rule.
    const backend = new ChatBackend(this, 'Backend', { instance, instanceArnForPolicies });

    // AI conversation in hitl-chat-app: the voice flow with a chat resume branch.
    const acxd = new AcxdApp(this, 'AiAgent', {
      secret: contactCenter.acxdSecret,
      applicationName: CHAT.acxdApplicationName,
      flowFile: 'chat/acxd/hitl-chat-flow.json',
      flowId: CHAT.flowId,
      contextVariables: CHAT.contextVariables,
      // Rich content the sample page draws (web/chat/app.js): next-step chips and the live review card.
      modalities: {
        QuickReplies: { type: 'object', properties: { options: { type: 'array', items: { type: 'string' } } } },
        ReviewStatus: { type: 'object', properties: { title: { type: 'string' }, detail: { type: 'string' } } },
      },
    });

    // Contact flows, task template and handoff queue.
    const flows = new ChatFlows(this, 'Flows', {
      instance,
      instanceArnForPolicies,
      approvalsQueueArn: routing.queue.attrQueueArn,
      hoursOfOperationArn: routing.hours.attrHoursOfOperationArn,
      acxd,
      backend,
    });

    // Read by scripts/serve-chat.mjs, which starts chats for the sample page with your AWS credentials.
    new CfnOutput(this, 'ChatInboundFlowId', {
      value: Fn.select(3, Fn.split('/', flows.inbound.attrContactFlowArn)),
      description: 'Inbound chat contact flow ID (serve-chat.mjs)',
    });
    new CfnOutput(this, 'InstanceId', { value: instance.instanceId, description: 'Connect instance ID (Touchpoint config)' });
    new CfnOutput(this, 'Region', { value: this.region, description: 'Region (Touchpoint config)' });
    new CfnOutput(this, 'ChatInboundFlow', { value: CHAT.inboundFlowName, description: 'Inbound chat contact flow' });
    new CfnOutput(this, 'ChatTaskTemplate', { value: flows.taskTemplate.attrArn, description: 'Approval task template' });
    new CfnOutput(this, 'ChatHandoffQueue', {
      value: flows.handoffQueueArn,
      description: 'Queue for chats the approver takes over (add it to a routing profile with the chat channel)',
    });
    new CfnOutput(this, 'ChatAcxdApplicationId', { value: acxd.applicationId, description: 'Agentic CX Designer application ID (chat)' });
  }
}
