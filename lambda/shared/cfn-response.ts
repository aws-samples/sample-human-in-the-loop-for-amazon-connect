// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { request } from 'node:https';

/** The parts of a CloudFormation custom resource event this project uses. */
export interface CfnEvent<P = Record<string, unknown>> {
  RequestType: 'Create' | 'Update' | 'Delete';
  ResponseURL: string;
  StackId: string;
  RequestId: string;
  LogicalResourceId: string;
  PhysicalResourceId?: string;
  ResourceProperties: P & { ServiceToken: string };
}

/** Sends the custom resource result back to CloudFormation. */
export function respond(
  event: CfnEvent<unknown>,
  status: 'SUCCESS' | 'FAILED',
  opts: { physicalResourceId?: string; reason?: string; data?: Record<string, string> } = {},
): Promise<void> {
  const body = JSON.stringify({
    Status: status,
    Reason: (opts.reason ?? 'See CloudWatch Logs').slice(0, 900),
    PhysicalResourceId: opts.physicalResourceId ?? event.PhysicalResourceId ?? event.LogicalResourceId,
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
    Data: opts.data,
  });
  const url = new URL(event.ResponseURL);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'PUT',
        headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
