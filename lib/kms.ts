// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { aws_iam as iam } from 'aws-cdk-lib';

/**
 * Key policy for this project's customer managed KMS keys, replacing CDK's default
 * `kms:*` for the account root.
 *
 * Every action is listed explicitly. The account root is kept as the principal so
 * access stays delegated to IAM: a principal can use the key only if its own IAM
 * policy also allows the action, and nobody (including CloudFormation) is locked out.
 * The actions cover what CloudFormation's AWS::KMS::Key handler needs, the CreateGrant
 * that Connect's storage association makes with the caller's permissions, and the
 * GenerateDataKey/Decrypt calls Secrets Manager, S3 and SQS make on a caller's behalf.
 *
 * For production, replace the account principal with named key-administrator roles and
 * the roles that use the key, and consider `kms:GrantIsForAWSResource` on CreateGrant
 * once Connect storage association has been tested with it.
 */
export function restrictedKeyPolicy(): iam.PolicyDocument {
  const account = new iam.AccountRootPrincipal();
  return new iam.PolicyDocument({
    statements: [
      new iam.PolicyStatement({
        sid: 'KeyAdministration',
        principals: [account],
        actions: [
          'kms:DescribeKey',
          'kms:EnableKey',
          'kms:DisableKey',
          'kms:EnableKeyRotation',
          'kms:DisableKeyRotation',
          'kms:GetKeyRotationStatus',
          'kms:RotateKeyOnDemand',
          'kms:ListKeyRotations',
          'kms:GetKeyPolicy',
          'kms:PutKeyPolicy',
          'kms:TagResource',
          'kms:UntagResource',
          'kms:ListResourceTags',
          'kms:UpdateKeyDescription',
          'kms:ScheduleKeyDeletion',
          'kms:CancelKeyDeletion',
          'kms:CreateAlias',
          'kms:UpdateAlias',
          'kms:DeleteAlias',
          'kms:ListGrants',
          'kms:RevokeGrant',
        ],
        resources: ['*'],
      }),
      new iam.PolicyStatement({
        sid: 'KeyUsage',
        principals: [account],
        actions: [
          'kms:Encrypt',
          'kms:Decrypt',
          'kms:ReEncryptFrom',
          'kms:ReEncryptTo',
          'kms:GenerateDataKey',
          'kms:GenerateDataKeyWithoutPlaintext',
          'kms:DescribeKey',
          'kms:CreateGrant',
        ],
        resources: ['*'],
      }),
    ],
  });
}
