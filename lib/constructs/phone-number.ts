// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import {
  CustomResource,
  Duration,
  Fn,
  RemovalPolicy,
  aws_connect as connect,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { PHONE_NUMBER } from '../config';

export interface DemoPhoneNumberProps {
  readonly instance: connect.CfnInstance;
  readonly inboundFlow: connect.CfnContactFlow;
}

/**
 * Claims a phone number for the instance and points it at the inbound flow. The same
 * number is the caller ID for callbacks. It is released when the stack is deleted.
 */
export class DemoPhoneNumber extends Construct {
  public readonly phoneNumber: connect.CfnPhoneNumber;
  /** E.164 number, e.g. +442079460000. */
  public readonly address: string;

  constructor(scope: Construct, id: string, props: DemoPhoneNumberProps) {
    super(scope, id);

    this.phoneNumber = new connect.CfnPhoneNumber(this, 'Number', {
      targetArn: props.instance.attrArn,
      type: PHONE_NUMBER.type,
      countryCode: PHONE_NUMBER.countryCode,
      description: 'HITL refund approval demo: inbound and callback number',
    });
    this.address = this.phoneNumber.attrAddress;

    // CloudFormation has no resource for "number -> flow", so a small function does it.
    const logGroup = new logs.LogGroup(this, 'FlowAssociationLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'FlowAssociationRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Points the demo phone number at the inbound flow',
      inlinePolicies: {
        associate: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['connect:AssociatePhoneNumberContactFlow', 'connect:DisassociatePhoneNumberContactFlow'],
              resources: [this.phoneNumber.attrPhoneNumberArn, props.inboundFlow.attrContactFlowArn, props.instance.attrArn],
            }),
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn],
            }),
          ],
        }),
      },
    });
    const fn = new nodejs.NodejsFunction(this, 'FlowAssociationFunction', {
      description: 'Custom resource: points the demo phone number at the inbound flow',
      entry: join(__dirname, '../../lambda/phone-number-flow/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.minutes(5),
      role,
      logGroup,
      bundling: { minify: true, sourceMap: false },
    });

    new CustomResource(this, 'InboundFlowAssociation', {
      serviceToken: fn.functionArn,
      resourceType: 'Custom::PhoneNumberContactFlow',
      properties: {
        InstanceId: props.instance.attrId,
        // arn:...:phone-number/<id> and arn:...:instance/<iid>/contact-flow/<fid>
        PhoneNumberId: Fn.select(1, Fn.split('/', this.phoneNumber.attrPhoneNumberArn)),
        ContactFlowId: Fn.select(3, Fn.split('/', props.inboundFlow.attrContactFlowArn)),
      },
    });
  }
}
