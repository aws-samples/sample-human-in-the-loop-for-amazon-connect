// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  CfnOutput,
  RemovalPolicy,
  SecretValue,
  Stack,
  StackProps,
  Validations,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ACXD_API_KEY_SECRET_NAME, ADMIN, ROUTING } from './config';
import { AdminUser } from './constructs/admin-user';
import { ApprovalRouting } from './constructs/approval-routing';
import { CasesModel } from './constructs/cases-model';
import { ConnectFoundation } from './constructs/connect-foundation';

export interface HitlDemoStackProps extends StackProps {
  /** Optional fixed Connect instance alias (must be globally unique). */
  readonly instanceAlias?: string;
}

/**
 * Step 1: the contact center. Connect instance, storage, Customer Profiles, Cases model,
 * approval routing and the two users. Step 3 (HitlAgentStack) builds on it.
 */
export class HitlDemoStack extends Stack {
  public readonly foundation: ConnectFoundation;
  public readonly routing: ApprovalRouting;
  public readonly casesModel: CasesModel;
  public readonly acxdSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: HitlDemoStackProps = {}) {
    super(scope, id, props);

    // Connect instance, encrypted storage, Customer Profiles and Cases.
    const foundation = (this.foundation = new ConnectFoundation(this, 'Connect', { instanceAlias: props.instanceAlias }));

    // Named admin user (hitl.admin) with the default Admin security profile.
    const admin = new AdminUser(this, 'Admin', { instance: foundation.instance, secretsKey: foundation.secretsKey });

    // Approvals queue, task-only routing profile, approver security profile and user.
    const routing = (this.routing = new ApprovalRouting(this, 'Routing', {
      instanceArn: foundation.instance.attrArn,
      secretsKey: foundation.secretsKey,
    }));

    // Cases fields, layout, rules, template, field options and event stream.
    const casesModel = (this.casesModel = new CasesModel(this, 'CasesModel', { domain: foundation.casesDomain }));

    // Agentic CX Designer API key and workspace ID, read by step 3. Created here with
    // placeholder values; you edit it in step 2 (README). CloudFormation only rewrites
    // the value if these placeholders change in code, so your edits are kept on later
    // deploys, and the secret is deleted with the stack. Encrypted with the stack's
    // customer managed key; the step 3 deploy role gets kms:Decrypt on it.
    const acxdSecret = (this.acxdSecret = new secretsmanager.Secret(this, 'AcxdApiKey', {
      secretName: ACXD_API_KEY_SECRET_NAME,
      description: 'Agentic CX Designer API key and workspace ID for the HITL demo. Edit the values (README step 2).',
      encryptionKey: foundation.secretsKey,
      secretObjectValue: {
        apiKey: SecretValue.unsafePlainText('REPLACE_WITH_ACXD_API_KEY'),
        workspaceId: SecretValue.unsafePlainText('REPLACE_WITH_WORKSPACE_ID'),
      },
      removalPolicy: RemovalPolicy.DESTROY,
    }));
    Validations.of(acxdSecret).acknowledge({
      id: 'AwsSolutions-SMG4',
      reason:
        'Holds an Agentic CX Designer API key, which can only be generated in the ACXD workspace UI; Secrets Manager cannot rotate it. Rotate by generating a new key and editing the secret (README).',
    });

    // ------------------------------------------------------------------ Outputs
    new CfnOutput(this, 'AccessUrl', {
      value: foundation.accessUrl,
      description: 'Amazon Connect admin website and agent workspace',
    });
    new CfnOutput(this, 'InstanceId', { value: foundation.instance.attrId, description: 'Connect instance ID' });
    new CfnOutput(this, 'InstanceArn', { value: foundation.instance.attrArn, description: 'Connect instance ARN' });
    new CfnOutput(this, 'CasesDomainArn', { value: foundation.casesDomain.attrDomainArn, description: 'Cases domain ARN' });
    new CfnOutput(this, 'AdminUsername', { value: ADMIN.username, description: 'Admin sign-in name' });
    new CfnOutput(this, 'AdminPasswordSecret', {
      value: admin.secret.secretName,
      description: 'Secrets Manager secret holding the admin initial password',
    });
    new CfnOutput(this, 'ApproverUsername', { value: ROUTING.approverUsername, description: 'Approver sign-in name' });
    new CfnOutput(this, 'ApproverPasswordSecret', {
      value: routing.approverSecret.secretName,
      description: 'Secrets Manager secret holding the approver initial password',
    });
    new CfnOutput(this, 'AcxdApiKeySecret', {
      value: acxdSecret.secretName,
      description: 'Secret to edit in step 2 with the Agentic CX Designer API key and workspace ID',
    });
    new CfnOutput(this, 'CasesDomainId', { value: foundation.casesDomain.attrDomainId, description: 'Cases domain ID' });
    new CfnOutput(this, 'CasesTemplateId', { value: casesModel.template.attrTemplateId, description: 'Cases template ID' });
  }
}
