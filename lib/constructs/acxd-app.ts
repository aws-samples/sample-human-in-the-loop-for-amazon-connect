// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ACXD, ACXD_API_KEY_SECRET_NAME, ACXD_APPLICATION_NAME, ACXD_LOCALE, ACXD_WORKSPACE_NAME } from '../config';

export interface AcxdAppProps {
  /** The step 1 secret holding the API key and workspace ID, encrypted with a customer managed key. */
  readonly secret: secretsmanager.ISecret;
  /** Application to deploy into. Default: ACXD_APPLICATION_NAME (the voice app). */
  readonly applicationName?: string;
  /** Flow definition file under lib/. Default: acxd/hitl-main-flow.json. */
  readonly flowFile?: string;
  /** Expected flowId in the flow file. Default: ACXD.flowId. */
  readonly flowId?: string;
  /** Context variables to create. Default: ACXD.contextVariables. */
  readonly contextVariables?: readonly string[];
  /** Custom modalities (id -> JSON schema) the flow uses, created or updated before the flow. Default: none. */
  readonly modalities?: Record<string, unknown>;
}

/**
 * Deploys the AI conversation into the Agentic CX Designer application `hitl-app`.
 *
 * The workspace, application and API key are created by hand (README step 2). This
 * construct runs a custom resource that reads the key from Secrets Manager, creates the
 * context variables and the `HITLmain` flow, sets the application's language, then
 * builds and deploys it. The flow definition is lib/acxd/hitl-main-flow.json.
 */
export class AcxdApp extends Construct {
  public readonly workspaceId: string;
  public readonly applicationId: string;
  public readonly deploymentAlias: string;

  constructor(scope: Construct, id: string, props: AcxdAppProps) {
    super(scope, id);

    const logGroup = new logs.LogGroup(this, 'DeployLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Not secret.grantRead: the key lives in step 1, and granting there would write this
    // role into the step 1 key policy (a cross-stack cycle). The key policy delegates use
    // of the key to IAM, so this role allows kms:Decrypt itself, only via Secrets Manager.
    const key = props.secret.encryptionKey;
    if (!key) throw new Error('AcxdApp: the API key secret must be encrypted with a customer managed key');
    const role = new iam.Role(this, 'DeployRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Deploys the HITL conversation into Agentic CX Designer',
      inlinePolicies: {
        deploy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [props.secret.secretArn] }),
            new iam.PolicyStatement({
              actions: ['kms:Decrypt'],
              resources: [key.keyArn],
              conditions: { StringEquals: { 'kms:ViaService': `secretsmanager.${Stack.of(this).region}.amazonaws.com` } },
            }),
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [logGroup.logGroupArn],
            }),
          ],
        }),
      },
    });

    const fn = new nodejs.NodejsFunction(this, 'DeployFunction', {
      description: 'Custom resource: deploys the HITL conversation into Agentic CX Designer',
      entry: join(__dirname, '../../lambda/acxd-deploy/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      // Builds and deployments are polled until they finish.
      timeout: Duration.minutes(14),
      role,
      logGroup,
      bundling: { minify: true, sourceMap: false, externalModules: [] },
    });

    const flowFile = props.flowFile ?? 'acxd/hitl-main-flow.json';
    const flowId = props.flowId ?? ACXD.flowId;
    const flow = JSON.parse(readFileSync(join(__dirname, '..', flowFile), 'utf8')) as { flowId: string };
    if (flow.flowId !== flowId) throw new Error(`${flowFile} flowId must be ${flowId}`);

    const deployment = new CustomResource(this, 'Deployment', {
      serviceToken: fn.functionArn,
      resourceType: 'Custom::AcxdAppDeployment',
      properties: {
        SecretId: ACXD_API_KEY_SECRET_NAME,
        WorkspaceName: ACXD_WORKSPACE_NAME,
        ApplicationName: props.applicationName ?? ACXD_APPLICATION_NAME,
        Locale: ACXD_LOCALE,
        Environment: ACXD.environment,
        ContextVariables: [...(props.contextVariables ?? ACXD.contextVariables)],
        ...(props.modalities ? { ModalitiesJson: JSON.stringify(props.modalities) } : {}),
        // Passed as one string so numbers in the flow are not turned into strings.
        FlowJson: JSON.stringify(flow),
        // Re-runs the deployment when the handler code changes, not just the flow.
        HandlerHash: createHash('sha256')
          .update(readFileSync(join(__dirname, '../../lambda/acxd-deploy/index.ts')))
          .digest('hex')
          .slice(0, 16),
      },
    });

    this.workspaceId = deployment.getAttString('WorkspaceId');
    this.applicationId = deployment.getAttString('ApplicationId');
    this.deploymentAlias = deployment.getAttString('DeploymentAlias');
  }
}
