// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import {
  CustomResource,
  Duration,
  RemovalPolicy,
  aws_cases as cases,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_nodejs as nodejs,
  aws_logs as logs,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import { CASES, CASE_FIELDS, CaseFieldKey } from '../config';

export interface CasesModelProps {
  readonly domain: cases.CfnDomain;
}

/**
 * The Cases data model approvers work in.
 *
 * - 9 custom fields (labels for approvers; stable keys for flows and code)
 * - Layout: the decision on top, request details below
 * - Case rules: "Approved credit" is shown and required only for Approved /
 *   Partially approved, so an approver can't save an approval without an amount
 * - Template "HITL Refund Approval" (Active)
 * - Single-select options and the case event stream (EventBridge) via a small
 *   custom resource (lambda/cases-config)
 */
export class CasesModel extends Construct {
  public readonly template: cases.CfnTemplate;
  private readonly fields: Record<CaseFieldKey, cases.CfnField>;

  /** Cases field ID for a field key, for use in flows and the callback. */
  public fieldId(key: CaseFieldKey): string {
    return this.fields[key].attrFieldId;
  }

  constructor(scope: Construct, id: string, props: CasesModelProps) {
    super(scope, id);

    const domainId = props.domain.attrDomainId;
    const domainArn = props.domain.attrDomainArn;

    // ------------------------------------------------------------------ Fields
    const fields = {} as Record<CaseFieldKey, cases.CfnField>;
    this.fields = fields;
    for (const [key, def] of Object.entries(CASE_FIELDS) as Array<[CaseFieldKey, (typeof CASE_FIELDS)[CaseFieldKey]]>) {
      fields[key] = new cases.CfnField(this, `Field-${key}`, {
        domainId,
        name: def.name,
        type: def.type,
        description: def.description,
        ...('multiline' in def && def.multiline ? { attributes: { text: { isMultiline: true } } } : {}),
      });
    }
    const fid = (key: CaseFieldKey) => fields[key].attrFieldId;

    // ------------------------------------------------------------------ Layout
    const group = (name: string, keys: CaseFieldKey[]) => ({
      fieldGroup: { name, fields: keys.map((k) => ({ id: fid(k) })) },
    });
    const layout = new cases.CfnLayout(this, 'Layout', {
      domainId,
      name: CASES.layoutName,
      content: {
        basic: {
          // Cases allows one field group per panel.
          topPanel: { sections: [group('Decision', ['approvalStatus', 'approvedAmount', 'adjustment'])] },
          moreInfo: {
            sections: [
              group('Request details', [
                'holdOutcome',
                'currentAmount',
                'expectedAmount',
                'reason',
                'conversationSummary',
                'callbackNumber',
              ]),
            ],
          },
        },
      },
    });

    // ------------------------------------------------------------------ Field options + event stream
    const allKeys = Object.keys(CASE_FIELDS) as CaseFieldKey[];
    const singleSelects = allKeys.filter((k) => CASE_FIELDS[k].type === 'SingleSelect');

    const handlerLogs = new logs.LogGroup(this, 'CasesConfigLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const handlerRole = new iam.Role(this, 'CasesConfigRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'Applies Cases field options and event configuration',
      inlinePolicies: {
        cases: new iam.PolicyDocument({
          statements: [
            // BatchPutFieldOptions is authorized against the domain and the field it
            // changes: only the single-select fields get options.
            new iam.PolicyStatement({
              sid: 'FieldOptions',
              actions: ['cases:BatchPutFieldOptions'],
              resources: [domainArn, ...singleSelects.map((k) => fields[k].attrFieldArn)],
            }),
            // The Service Authorization Reference authorizes PutCaseEventConfiguration on
            // the domain. The fields the event stream includes are listed too (custom
            // fields by ARN, system fields by their fixed IDs), so per-field checks are
            // also covered without a wildcard.
            new iam.PolicyStatement({
              sid: 'EventStream',
              actions: ['cases:PutCaseEventConfiguration'],
              resources: [
                domainArn,
                ...allKeys.map((k) => fields[k].attrFieldArn),
                ...CASES.eventSystemFields.map((systemFieldId) => `${domainArn}/field/${systemFieldId}`),
              ],
            }),
            new iam.PolicyStatement({
              actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [handlerLogs.logGroupArn],
            }),
          ],
        }),
      },
    });

    const handler = new nodejs.NodejsFunction(this, 'CasesConfigFunction', {
      description: 'Custom resource: Cases field options and event stream',
      entry: join(__dirname, '../../lambda/cases-config/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: Duration.minutes(2),
      memorySize: 256,
      role: handlerRole,
      logGroup: handlerLogs,
      bundling: { minify: true, sourceMap: false },
    });

    const casesConfig = new CustomResource(this, 'CasesConfig', {
      serviceToken: handler.functionArn,
      resourceType: 'Custom::CasesModelConfig',
      properties: {
        DomainId: domainId,
        FieldOptions: singleSelects.map((k) => ({
          FieldId: fid(k),
          Options: (CASE_FIELDS[k] as { options: ReadonlyArray<{ name: string; value: string }> }).options.map((o) => ({
            Name: o.name,
            Value: o.value,
          })),
        })),
        EventFieldIds: [...CASES.eventSystemFields, ...(Object.keys(CASE_FIELDS) as CaseFieldKey[]).map(fid)],
      },
    });

    // ------------------------------------------------------------------ Case rules
    const statusIs = (value: string, result: boolean) => ({
      equalTo: { operandOne: { fieldId: fid('approvalStatus') }, operandTwo: { stringValue: value }, result },
    });
    const approvedAmountRequired = new cases.CfnCaseRule(this, 'ApprovedAmountRequiredRule', {
      domainId,
      name: 'Approved credit required for approvals',
      description: 'Approved credit must be entered when the decision is Approved or Partially approved.',
      rule: { required: { defaultValue: false, conditions: [statusIs('approved', true), statusIs('partial', true)] } },
    });
    const approvedAmountHidden = new cases.CfnCaseRule(this, 'ApprovedAmountHiddenRule', {
      domainId,
      name: 'Approved credit only for approvals',
      description: 'Hide Approved credit until the decision is Approved or Partially approved.',
      rule: { hidden: { defaultValue: true, conditions: [statusIs('approved', false), statusIs('partial', false)] } },
    });

    // ------------------------------------------------------------------ Template
    const template = (this.template = new cases.CfnTemplate(this, 'Template', {
      domainId,
      name: CASES.templateName,
      description: 'Human approval for AI-requested bill credits',
      status: 'Active',
      layoutConfiguration: { defaultLayout: layout.attrLayoutId },
      rules: [
        { caseRuleId: approvedAmountRequired.attrCaseRuleId, fieldId: fid('approvedAmount') },
        { caseRuleId: approvedAmountHidden.attrCaseRuleId, fieldId: fid('approvedAmount') },
      ],
    }));
    // Options must exist before the template goes live.
    template.node.addDependency(casesConfig);
  }
}
