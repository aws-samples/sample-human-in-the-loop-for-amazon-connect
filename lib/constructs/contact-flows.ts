// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { aws_connect as connect } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import {
  ACXD_APPLICATION_NAME,
  ACXD_LOCALE,
  ACXD_WORKSPACE_NAME,
  CASE_FIELDS,
  CaseFieldKey,
  FLOWS,
  HOLD_MUSIC_PROMPT,
  VOICE,
} from '../config';
import { AcxdApp } from './acxd-app';
import { CasesModel } from './cases-model';
import { ConnectLookup } from './connect-lookup';

export interface ContactFlowsProps {
  readonly instance: connect.CfnInstance;
  readonly approvalsQueueArn: string;
  readonly casesModel: CasesModel;
  readonly acxd: AcxdApp;
}

/**
 * The three contact flows, from the templates in lib/flows/.
 *
 * - HITL-Refund-Inbound: AI agent -> case -> task -> wait on the case -> resume or callback
 * - HITL-Approval-Task: links the task to its case and routes it to the approvals queue
 * - HITL-Refund-Outcome: outbound callback that hands the decision back to the AI agent
 *
 * Templates use {{Placeholders}} for every ID; they are filled in here.
 */
export class ContactFlows extends Construct {
  public readonly inbound: connect.CfnContactFlow;
  public readonly approvalTask: connect.CfnContactFlow;
  public readonly outcome: connect.CfnContactFlow;

  constructor(scope: Construct, id: string, props: ContactFlowsProps) {
    super(scope, id);
    const instanceArn = props.instance.attrArn;

    // The hold music is one of Connect's default prompts; look its ARN up by name.
    const holdMusicPrompt = new ConnectLookup(this, 'Lookup', { instance: props.instance, types: ['prompt'] }).find(
      'HoldMusicPrompt',
      'prompt',
      HOLD_MUSIC_PROMPT,
    );

    const fieldValues = Object.fromEntries(
      (Object.keys(CASE_FIELDS) as CaseFieldKey[]).map((k) => [`Field.${k}`, props.casesModel.fieldId(k)]),
    );
    const common: Record<string, string> = {
      ...fieldValues,
      ApprovalsQueueArn: props.approvalsQueueArn,
      CasesTemplateId: props.casesModel.template.attrTemplateId,
      AcxdWorkspaceId: props.acxd.workspaceId,
      AcxdApplicationId: props.acxd.applicationId,
      AcxdAlias: props.acxd.deploymentAlias,
      AcxdWorkspaceName: ACXD_WORKSPACE_NAME,
      AcxdApplicationName: ACXD_APPLICATION_NAME,
      HoldMusicPromptArn: holdMusicPrompt.arn,
    };

    const flow = (flowId: string, name: string, description: string, file: string, extra: Record<string, string> = {}) =>
      new connect.CfnContactFlow(this, flowId, {
        instanceArn,
        name,
        description,
        type: 'CONTACT_FLOW',
        state: 'ACTIVE',
        content: render(file, { ...common, ...extra }),
      });

    this.approvalTask = flow(
      'ApprovalTaskFlow',
      FLOWS.approvalTask,
      'Links the approval task to its case and routes it to the approvals queue',
      'approval-task.json',
    );
    this.outcome = flow(
      'OutcomeFlow',
      FLOWS.outcome,
      'Outbound callback: the AI agent tells the customer the decision',
      'refund-outcome.json',
    );
    this.inbound = flow(
      'InboundFlow',
      FLOWS.inbound,
      'Inbound: AI agent, then case, approval task, hold on the case, resume or callback',
      'refund-inbound.json',
      { ApprovalTaskFlowArn: this.approvalTask.attrContactFlowArn },
    );
  }
}

/** Fills a flow template's {{Placeholders}} and the voice and language settings. `dir` is relative to lib/constructs. */
export function render(file: string, values: Record<string, string>, dir = '../flows'): string {
  // Compact the JSON first, then substitute (values may be CDK tokens).
  let content = JSON.stringify(JSON.parse(readFileSync(join(__dirname, dir, file), 'utf8')));
  content = content
    .split('"en-GB"').join(JSON.stringify(ACXD_LOCALE))
    .split('"AMY"').join(JSON.stringify(VOICE.name))
    .split('"connect:agentic"').join(JSON.stringify(VOICE.engine));
  for (const [key, value] of Object.entries(values)) content = content.split(`{{${key}}}`).join(value);
  const missing = content.match(/\{\{[A-Za-z.]+\}\}/g);
  if (missing) throw new Error(`${file}: no value for ${[...new Set(missing)].join(', ')}`);
  return content;
}
