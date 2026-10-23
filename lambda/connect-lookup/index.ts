// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom resource: finds one of the instance's default security profiles, routing
 * profiles or prompts by name and returns its ID and ARN.
 *
 * Connect creates these itself, so they have no CloudFormation resource. The List APIs
 * are authorized against the instance only, so the function needs no wildcard. The
 * lookup is retried while the function's IAM permissions propagate.
 */
import {
  ConnectClient,
  paginateListPrompts,
  paginateListRoutingProfiles,
  paginateListSecurityProfiles,
} from '@aws-sdk/client-connect';
import { CfnEvent, respond } from '../shared/cfn-response';

type ResourceType = 'security-profile' | 'routing-profile' | 'prompt';

interface Props {
  InstanceId: string;
  ResourceType: ResourceType;
  Name: string;
}

interface Summary {
  Id?: string;
  Arn?: string;
  Name?: string;
}

const client = new ConnectClient({});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set(['AccessDeniedException', 'ThrottlingException', 'InternalServiceException']);

/** Retries for up to ~2 minutes on permission propagation and throttling. */
async function withRetry<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const name = (err as Error).name;
      if (!RETRYABLE.has(name) || attempt >= 12) throw err;
      console.log(JSON.stringify({ msg: 'retrying', attempt, error: name }));
      await sleep(Math.min(2_000 * attempt, 15_000));
    }
  }
}

/** Pages through the List API for `type` and returns every summary. */
async function list(type: ResourceType, InstanceId: string): Promise<Summary[]> {
  const summaries: Summary[] = [];
  const config = { client };
  if (type === 'security-profile') {
    for await (const page of paginateListSecurityProfiles(config, { InstanceId })) {
      summaries.push(...(page.SecurityProfileSummaryList ?? []));
    }
  } else if (type === 'routing-profile') {
    for await (const page of paginateListRoutingProfiles(config, { InstanceId })) {
      summaries.push(...(page.RoutingProfileSummaryList ?? []));
    }
  } else if (type === 'prompt') {
    for await (const page of paginateListPrompts(config, { InstanceId })) {
      summaries.push(...(page.PromptSummaryList ?? []));
    }
  } else {
    throw new Error(`Unsupported ResourceType "${String(type)}"`);
  }
  return summaries;
}

export const handler = async (event: CfnEvent<Props>): Promise<void> => {
  const { InstanceId, ResourceType, Name } = event.ResourceProperties;
  console.log(JSON.stringify({ requestType: event.RequestType, ResourceType, Name }));
  try {
    // Delete: nothing to undo, the lookup created nothing.
    if (event.RequestType === 'Delete') {
      await respond(event, 'SUCCESS', { physicalResourceId: event.PhysicalResourceId });
      return;
    }
    const match = (await withRetry(() => list(ResourceType, InstanceId))).find((s) => s.Name === Name);
    if (!match?.Id || !match.Arn) throw new Error(`No ${ResourceType} named "${Name}" in instance ${InstanceId}`);
    await respond(event, 'SUCCESS', { physicalResourceId: match.Arn, reason: 'OK', data: { Id: match.Id, Arn: match.Arn } });
  } catch (err) {
    console.error(err);
    await respond(event, 'FAILED', { reason: (err as Error).message ?? String(err) });
  }
};
