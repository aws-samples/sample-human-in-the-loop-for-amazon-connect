// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { CfnOutput, Stack, StackProps, Token } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { FLOWS } from './config';
import { AcxdApp } from './constructs/acxd-app';
import { Callback } from './constructs/callback';
import { ContactFlows } from './constructs/contact-flows';
import { DemoPhoneNumber } from './constructs/phone-number';
import { HitlDemoStack } from './hitl-demo-stack';

export interface HitlAgentStackProps extends StackProps {
  /** The step 1 stack: instance, routing and Cases model. */
  readonly contactCenter: HitlDemoStack;
}

/**
 * Step 3: the AI agent, contact flows, phone number and callback.
 *
 * Needs the Agentic CX Designer workspace, application and API key from README step 2.
 * The first resource reads the key; if it is missing or wrong, the deploy stops there.
 */
export class HitlAgentStack extends Stack {
  constructor(scope: Construct, id: string, props: HitlAgentStackProps) {
    super(scope, id, props);
    const contactCenter = props.contactCenter;
    const { foundation, routing, casesModel } = contactCenter;
    this.addStackDependency(contactCenter);

    // Named step 1 outputs, read with Fn::GetStackOutput. Used for IAM resource
    // patterns so cdk-nag findings on them have stable, acknowledgeable names.
    const step1Output = (outputName: string) =>
      Token.asString({
        'Fn::GetStackOutput': { StackName: contactCenter.stackName, Region: contactCenter.region, OutputName: outputName },
      });
    const instanceArnForPolicies = step1Output('InstanceArn');
    const domainArnForPolicies = step1Output('CasesDomainArn');

    // AI conversation in hitl-app: context variables, flow, language, build, deployment.
    const acxd = new AcxdApp(this, 'AiAgent', { secret: contactCenter.acxdSecret });

    // Inbound, approval-task and callback-outcome flows.
    const flows = new ContactFlows(this, 'Flows', {
      instance: foundation.instance,
      approvalsQueueArn: routing.queue.attrQueueArn,
      casesModel,
      acxd,
    });

    // Phone number for inbound calls and as the callback caller ID.
    const phone = new DemoPhoneNumber(this, 'PhoneNumber', { instance: foundation.instance, inboundFlow: flows.inbound });

    // Callback when the decision lands after the caller has left.
    new Callback(this, 'Callback', {
      instance: foundation.instance,
      instanceArnForPolicies,
      casesDomain: foundation.casesDomain,
      domainArnForPolicies,
      casesModel,
      outcomeFlow: flows.outcome,
      phoneNumber: phone,
    });

    new CfnOutput(this, 'DemoPhoneNumber', { value: phone.address, description: 'Call this number to start the demo' });
    new CfnOutput(this, 'InboundFlow', { value: FLOWS.inbound, description: 'Inbound contact flow' });
    new CfnOutput(this, 'AcxdApplicationId', { value: acxd.applicationId, description: 'Agentic CX Designer application ID' });
    new CfnOutput(this, 'AcxdDeploymentAlias', {
      value: acxd.deploymentAlias,
      description: 'Agentic CX Designer deployment alias used by the flows',
    });
  }
}
