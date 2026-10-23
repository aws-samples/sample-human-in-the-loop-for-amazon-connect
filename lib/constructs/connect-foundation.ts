// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import {
  Aws,
  Duration,
  Fn,
  RemovalPolicy,
  aws_cases as cases,
  aws_connect as connect,
  aws_customerprofiles as profiles,
  aws_iam as iam,
  aws_kms as kms,
  aws_s3 as s3,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { PROJECT_PREFIX } from '../config';
import { restrictedKeyPolicy } from '../kms';

/**
 * Why the access-logs bucket has no server access logging of its own (CKV_AWS_18,
 * cfn-guard S3_BUCKET_LOGGING_ENABLED).
 */
const ACCESS_LOGS_LOGGING_SUPPRESSION =
  "This bucket is the server access log destination for the storage bucket. Logging it to itself would log its own log writes in a loop, and logging it to the storage bucket would loop back here. Only the S3 logging service may write to it (bucket policy, scoped to the storage bucket's ARN and this account). Public access is blocked, TLS is required, and object ownership is enforced.";

/**
 * Denies any request to the bucket that does not use TLS.
 *
 * Written out instead of `enforceSSL` because CDK renders the condition value as the
 * string "false", and cfn-guard S3_BUCKET_SSL_REQUESTS_ONLY only matches boolean false.
 * IAM treats them the same.
 */
function denyInsecureTransport(bucket: s3.Bucket): void {
  bucket.addToResourcePolicy(
    new iam.PolicyStatement({
      sid: 'DenyInsecureTransport',
      effect: iam.Effect.DENY,
      principals: [new iam.StarPrincipal()],
      actions: ['s3:*'],
      resources: [bucket.bucketArn, bucket.arnForObjects('*')],
      conditions: { Bool: { 'aws:SecureTransport': false } },
    }),
  );
}

export interface ConnectFoundationProps {
  /**
   * Optional fixed Connect instance alias. Aliases are globally unique, so by
   * default a stable suffix derived from the stack ID is appended.
   */
  readonly instanceAlias?: string;
}

/**
 * The Amazon Connect instance and everything it needs at instance level.
 *
 * - Connect instance (inbound + outbound voice, flow logs, Contact Lens)
 * - Encrypted S3 storage for recordings, transcripts and reports
 * - Customer Profiles domain, associated with the instance (required by Cases)
 * - Cases domain, associated with the instance
 *
 * Tasks need no instance flag: every instance supports the task channel.
 */
export class ConnectFoundation extends Construct {
  public readonly instance: connect.CfnInstance;
  public readonly instanceAlias: string;
  public readonly casesDomain: cases.CfnDomain;
  public readonly profilesDomain: profiles.CfnDomain;
  public readonly storageBucket: s3.Bucket;
  public readonly storageKey: kms.Key;
  /** The storage key, as a reference, for encrypting this stack's secrets. */
  public readonly secretsKey: kms.IKey;

  constructor(scope: Construct, id: string, props: ConnectFoundationProps = {}) {
    super(scope, id);

    // Alias: connect-hitl-demo-<8 hex chars>. The suffix comes from the CloudFormation
    // stack ID (fixed for the life of the stack), so it never changes between deploys.
    const stackUuid = Fn.select(2, Fn.split('/', Aws.STACK_ID));
    const suffix = Fn.select(0, Fn.split('-', stackUuid));
    this.instanceAlias = props.instanceAlias ?? Fn.join('-', [PROJECT_PREFIX, suffix]);

    // ------------------------------------------------------------------ Storage
    this.storageKey = new kms.Key(this, 'StorageKey', {
      description: `${PROJECT_PREFIX} Amazon Connect storage and secrets encryption`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
      policy: restrictedKeyPolicy(),
    });
    // A reference rather than the Key itself: given an owned Key, the Secret construct
    // appends its own kms:ViaService key-policy statements with wildcard actions
    // (kms:ReEncrypt*, kms:GenerateDataKey*), and a cross-stack grantRead would write
    // the step 3 role into this key policy (a dependency cycle). The KeyUsage statement
    // already delegates use of the key to IAM, and Secrets Manager calls KMS with the
    // caller's permissions, so each consumer adds kms:Decrypt to its own role.
    this.secretsKey = kms.Key.fromKeyArn(this, 'SecretsKey', this.storageKey.keyArn);

    const accessLogsBucket = new s3.Bucket(this, 'AccessLogsBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED, // S3 server access logs require SSE-S3
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: Duration.days(365), noncurrentVersionExpiration: Duration.days(30) }],
    });
    denyInsecureTransport(accessLogsBucket);
    // No server access logging on the log destination itself: see
    // ACCESS_LOGS_LOGGING_SUPPRESSION. Suppressed on this one bucket only.
    const accessLogsCfn = accessLogsBucket.node.defaultChild as s3.CfnBucket;
    accessLogsCfn.addMetadata('checkov', { skip: [{ id: 'CKV_AWS_18', comment: ACCESS_LOGS_LOGGING_SUPPRESSION }] });
    accessLogsCfn.addMetadata('guard', { SuppressedRules: ['S3_BUCKET_LOGGING_ENABLED'] });

    this.storageBucket = new s3.Bucket(this, 'StorageBucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.storageKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 'storage-bucket/',
      removalPolicy: RemovalPolicy.RETAIN,
    });
    denyInsecureTransport(this.storageBucket);

    // ------------------------------------------------------------------ Instance
    this.instance = new connect.CfnInstance(this, 'Instance', {
      identityManagementType: 'CONNECT_MANAGED',
      instanceAlias: this.instanceAlias,
      attributes: {
        inboundCalls: true,
        outboundCalls: true, // callback uses StartOutboundVoiceContact
        contactflowLogs: true, // flows use "Set logging behavior"
        contactLens: true, // real-time conversational analytics, needed for AI agents on voice
        autoResolveBestVoices: true,
      },
    });

    const storageConfigs = [
      { id: 'CallRecordings', resourceType: 'CALL_RECORDINGS', prefix: 'connect/call-recordings' },
      { id: 'ChatTranscripts', resourceType: 'CHAT_TRANSCRIPTS', prefix: 'connect/chat-transcripts' },
      { id: 'ScheduledReports', resourceType: 'SCHEDULED_REPORTS', prefix: 'connect/reports' },
    ];
    // Created one at a time: concurrent storage associations on the same instance
    // can race, and one is silently lost even though CloudFormation reports success.
    let previous: connect.CfnInstanceStorageConfig | undefined;
    for (const cfg of storageConfigs) {
      const storageConfig = new connect.CfnInstanceStorageConfig(this, `${cfg.id}StorageConfig`, {
        instanceArn: this.instance.attrArn,
        resourceType: cfg.resourceType,
        storageType: 'S3',
        s3Config: {
          bucketName: this.storageBucket.bucketName,
          bucketPrefix: cfg.prefix,
          encryptionConfig: { encryptionType: 'KMS', keyId: this.storageKey.keyArn },
        },
      });
      if (previous) storageConfig.addResourceDependency(previous);
      previous = storageConfig;
    }

    // ------------------------------------------------------------------ Customer Profiles
    // Cases requires it. The integration whose Uri is the instance ARN is what
    // associates the profiles domain with the instance.
    this.profilesDomain = new profiles.CfnDomain(this, 'ProfilesDomain', {
      domainName: Fn.join('-', ['amazon-connect', this.instanceAlias]),
      defaultExpirationDays: 366,
    });
    const profilesIntegration = new profiles.CfnIntegration(this, 'ProfilesConnectIntegration', {
      domainName: this.profilesDomain.ref,
      uri: this.instance.attrArn,
      objectTypeName: 'CTR',
    });

    // ------------------------------------------------------------------ Cases
    // The domain on its own is NOT linked to the instance; the CASES_DOMAIN
    // integration association does that.
    this.casesDomain = new cases.CfnDomain(this, 'CasesDomain', {
      name: Fn.join('-', [this.instanceAlias, 'cases']),
    });
    const casesAssociation = new connect.CfnIntegrationAssociation(this, 'CasesAssociation', {
      instanceId: this.instance.attrArn,
      integrationType: 'CASES_DOMAIN',
      integrationArn: this.casesDomain.attrDomainArn,
    });
    casesAssociation.addResourceDependency(profilesIntegration);
  }

  /** Connect admin and agent workspace URL. */
  public get accessUrl(): string {
    return Fn.join('', ['https://', this.instanceAlias, '.my.connect.aws']);
  }
}
