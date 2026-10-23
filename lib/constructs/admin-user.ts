// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  Validations,
  aws_connect as connect,
  aws_kms as kms,
  aws_secretsmanager as secretsmanager,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { ADMIN, PROJECT_PREFIX } from '../config';
import { ConnectLookup } from './connect-lookup';

export interface AdminUserProps {
  readonly instance: connect.CfnInstance;
  /** Customer managed key that encrypts the password secret. */
  readonly secretsKey: kms.IKey;
}

/**
 * A named Connect admin user, `hitl.admin`.
 *
 * Agentic CX Designer's workspace pages (workspaces, users, roles, programmatic
 * users) need a signed-in Connect user, not emergency access, so the stack creates one.
 *
 * It gets the instance's default "Admin" security profile and "Basic Routing Profile".
 * Connect creates both itself, so they have no CloudFormation resource; the stack looks
 * them up by name at deploy time.
 */
export class AdminUser extends Construct {
  public readonly user: connect.CfnUser;
  public readonly secret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: AdminUserProps) {
    super(scope, id);
    const instanceArn = props.instance.attrArn;

    const lookup = new ConnectLookup(this, 'Lookup', {
      instance: props.instance,
      types: ['security-profile', 'routing-profile'],
    });
    const adminSecurityProfileArn = lookup.find('AdminSecurityProfile', 'security-profile', ADMIN.securityProfileName).arn;
    const basicRoutingProfileArn = lookup.find('BasicRoutingProfile', 'routing-profile', ADMIN.routingProfileName).arn;

    // Connect only accepts a password when the user is created, so never change
    // or replace this secret on a deployed stack. It only seeds the initial password.
    // Encrypted with the stack's customer managed key.
    this.secret = new secretsmanager.Secret(this, 'Password', {
      description: `${PROJECT_PREFIX} initial password for Connect user ${ADMIN.username}`,
      encryptionKey: props.secretsKey,
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ username: ADMIN.username }),
        generateStringKey: 'password',
        passwordLength: 24,
        excludePunctuation: true,
        requireEachIncludedType: true,
      },
    });
    Validations.of(this.secret).acknowledge({
      id: 'AwsSolutions-SMG4',
      reason:
        'Initial password for a Connect-managed user. Connect does not accept password updates through CloudFormation, so rotation would break the stack; the admin changes it after first sign-in.',
    });

    this.user = new connect.CfnUser(this, 'User', {
      instanceArn,
      username: ADMIN.username,
      password: this.secret.secretValueFromJson('password').unsafeUnwrap(),
      identityInfo: { firstName: 'HITL', lastName: 'Admin' },
      phoneConfig: { phoneType: 'SOFT_PHONE', autoAccept: false, afterContactWorkTimeLimit: 0 },
      routingProfileArn: basicRoutingProfileArn,
      securityProfileArns: [adminSecurityProfileArn],
    });
  }
}
