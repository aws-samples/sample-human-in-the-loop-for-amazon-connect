// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import {
  CustomResource,
  Duration,
  RemovalPolicy,
  aws_connect as connect,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';

export type ConnectLookupType = 'security-profile' | 'routing-profile' | 'prompt';

/** The List action that finds each resource type. */
const LIST_ACTIONS: Record<ConnectLookupType, string> = {
  'security-profile': 'connect:ListSecurityProfiles',
  'routing-profile': 'connect:ListRoutingProfiles',
  prompt: 'connect:ListPrompts',
};

export interface ConnectLookupProps {
  readonly instance: connect.CfnInstance;
  /** Resource types this lookup may find. Its role can only list these. */
  readonly types: ConnectLookupType[];
}

/**
 * Finds the instance's default security profiles, routing profiles and prompts by name.
 *
 * Connect creates these itself, so they have no CloudFormation resource. A small
 * function pages through the List API and returns the match's ID and ARN. List APIs
 * are authorized against the instance only (Service Authorization Reference), so the
 * role needs no wildcard; Search* would also need Describe* on every profile or prompt ARN.
 */
export class ConnectLookup extends Construct {
  private readonly fn: lambda.IFunction;
  private readonly instance: connect.CfnInstance;
  private readonly types: ReadonlySet<ConnectLookupType>;

  constructor(scope: Construct, id: string, props: ConnectLookupProps) {
    super(scope, id);
    this.instance = props.instance;
    this.types = new Set(props.types);

    const logGroup = new logs.LogGroup(this, 'Logs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Looks up default Connect resources by name (List APIs on one instance)',
      inlinePolicies: {
        lookup: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: [...this.types].map((t) => LIST_ACTIONS[t]),
              resources: [props.instance.attrArn],
            }),
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn],
            }),
          ],
        }),
      },
    });
    this.fn = new nodejs.NodejsFunction(this, 'Function', {
      description: 'Custom resource: looks up default Connect resources by name',
      entry: join(__dirname, '../../lambda/connect-lookup/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.minutes(3),
      role,
      logGroup,
      bundling: { minify: true, sourceMap: false },
    });
  }

  /** Looks up the resource of `type` named `name`, at deploy time. */
  public find(id: string, type: ConnectLookupType, name: string): { id: string; arn: string } {
    if (!this.types.has(type)) throw new Error(`ConnectLookup ${this.node.path} was not given type ${type}`);
    const resource = new CustomResource(this, id, {
      serviceToken: this.fn.functionArn,
      resourceType: 'Custom::ConnectLookup',
      properties: { InstanceId: this.instance.attrId, ResourceType: type, Name: name },
    });
    return { id: resource.getAttString('Id'), arn: resource.getAttString('Arn') };
  }
}
