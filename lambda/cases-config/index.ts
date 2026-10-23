// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom resource: applies the two Cases settings CloudFormation has no resource for yet:
 *  - single-select field options (BatchPutFieldOptions)
 *  - case event stream to EventBridge (PutCaseEventConfiguration)
 *
 * Delete is a no-op: the options and event configuration go with the fields and domain.
 */
import {
  BatchPutFieldOptionsCommand,
  ConnectCasesClient,
  PutCaseEventConfigurationCommand,
} from '@aws-sdk/client-connectcases';
import { CfnEvent, respond } from '../shared/cfn-response';

interface Props {
  DomainId: string;
  FieldOptions?: Array<{ FieldId: string; Options: Array<{ Name: string; Value: string }> }>;
  EventFieldIds: string[];
}

const client = new ConnectCasesClient({});

async function apply(p: Props): Promise<void> {
  for (const f of p.FieldOptions ?? []) {
    const options = f.Options.map((o) => ({ name: o.Name, value: o.Value, active: true }));
    const res = await client.send(new BatchPutFieldOptionsCommand({ domainId: p.DomainId, fieldId: f.FieldId, options }));
    if (res.errors?.length) throw new Error(`BatchPutFieldOptions: ${JSON.stringify(res.errors)}`);
  }
  await client.send(
    new PutCaseEventConfigurationCommand({
      domainId: p.DomainId,
      eventBridge: {
        enabled: true,
        includedData: {
          caseData: { fields: p.EventFieldIds.map((id) => ({ id })) },
          relatedItemData: { includeContent: false },
        },
      },
    }),
  );
}

export const handler = async (event: CfnEvent<Props>): Promise<void> => {
  console.log(JSON.stringify({ requestType: event.RequestType, logicalResourceId: event.LogicalResourceId }));
  // Keep the physical ID stable across updates so CloudFormation never issues a replacement Delete.
  const physicalResourceId = event.PhysicalResourceId ?? `cases-config-${event.ResourceProperties.DomainId}`;
  try {
    if (event.RequestType !== 'Delete') await apply(event.ResourceProperties);
    await respond(event, 'SUCCESS', { physicalResourceId, reason: 'OK' });
  } catch (err) {
    console.error(err);
    await respond(event, 'FAILED', { physicalResourceId, reason: (err as Error).message ?? String(err) });
  }
};
