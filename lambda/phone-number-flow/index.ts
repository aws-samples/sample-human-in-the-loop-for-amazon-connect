// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom resource: points a claimed phone number at a contact flow.
 *
 * CloudFormation has no resource for this association. The calls are retried while
 * the function's IAM permissions propagate, and a failed disassociation never blocks a
 * stack delete (releasing the number removes the association anyway).
 */
import {
  AssociatePhoneNumberContactFlowCommand,
  ConnectClient,
  DisassociatePhoneNumberContactFlowCommand,
} from '@aws-sdk/client-connect';
import { CfnEvent, respond } from '../shared/cfn-response';

interface Props {
  InstanceId: string;
  PhoneNumberId: string;
  ContactFlowId: string;
}

const connect = new ConnectClient({});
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

export const handler = async (event: CfnEvent<Props>): Promise<void> => {
  const { InstanceId, PhoneNumberId, ContactFlowId } = event.ResourceProperties;
  console.log(JSON.stringify({ requestType: event.RequestType, PhoneNumberId, ContactFlowId }));
  try {
    if (event.RequestType === 'Delete') {
      try {
        await withRetry(() =>
          connect.send(new DisassociatePhoneNumberContactFlowCommand({ InstanceId, PhoneNumberId })),
        );
      } catch (err) {
        console.warn('disassociate failed; continuing so the stack delete is not blocked', err);
      }
      await respond(event, 'SUCCESS', { physicalResourceId: event.PhysicalResourceId });
      return;
    }
    await withRetry(() =>
      connect.send(new AssociatePhoneNumberContactFlowCommand({ InstanceId, PhoneNumberId, ContactFlowId })),
    );
    await respond(event, 'SUCCESS', { physicalResourceId: PhoneNumberId, reason: 'OK' });
  } catch (err) {
    console.error(err);
    await respond(event, 'FAILED', { reason: (err as Error).message ?? String(err) });
  }
};
