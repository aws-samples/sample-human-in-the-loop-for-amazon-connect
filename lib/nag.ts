// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { Stack, Validations, aws_iam as iam } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

/**
 * Acknowledges every AwsSolutions-IAM5 (wildcard) finding on the policies under `scope`,
 * with one reason. cdk-nag v3 needs one acknowledgement per finding, named after the
 * resolved resource, so the IDs are derived from the policy documents at synth time.
 */
export function acknowledgeWildcards(scope: IConstruct, reason: string): void {
  const stack = Stack.of(scope);
  for (const child of scope.node.findAll()) {
    if (!(child instanceof iam.CfnPolicy) && !(child instanceof iam.CfnRole)) continue;
    const docs =
      child instanceof iam.CfnPolicy
        ? [child.policyDocument]
        : ((child.policies as iam.CfnRole.PolicyProperty[] | undefined) ?? []).map((p) => p.policyDocument);
    for (const doc of docs) {
      const resolved = stack.resolve(doc) as { Statement?: Array<{ Action?: unknown; Resource?: unknown }> };
      for (const statement of resolved.Statement ?? []) {
        for (const action of ([] as unknown[]).concat(statement.Action ?? [])) {
          if (typeof action === 'string' && action.includes('*')) {
            Validations.of(child).acknowledge({ id: `AwsSolutions-IAM5[Action::${action}]`, reason });
          }
        }
        for (const resource of ([] as unknown[]).concat(statement.Resource ?? [])) {
          const name = nagResourceName(resource);
          if (name?.includes('*')) Validations.of(child).acknowledge({ id: `AwsSolutions-IAM5[Resource::${name}]`, reason });
        }
      }
    }
  }
}

/** Renders a resolved resource the way cdk-nag names it, e.g. "<Instance1234.Arn>/prompt/*". */
function nagResourceName(resource: unknown): string | undefined {
  if (typeof resource === 'string') return resource;
  const r = resource as Record<string, unknown>;
  if (Array.isArray(r?.['Fn::Join'])) {
    const [sep, parts] = r['Fn::Join'] as [string, unknown[]];
    return parts.map((p) => nagResourceName(p) ?? '').join(sep);
  }
  if (Array.isArray(r?.['Fn::GetAtt'])) return `<${(r['Fn::GetAtt'] as string[]).join('.')}>`;
  if (typeof r?.Ref === 'string') return `<${r.Ref}>`;
  // Cross-stack references: cdk-nag shows the export name as-is, without brackets.
  if (r?.['Fn::ImportValue'] !== undefined) {
    const v = r['Fn::ImportValue'];
    return typeof v === 'string' ? v : JSON.stringify(v);
  }
  // Any other intrinsic (e.g. Fn::GetStackOutput) is shown as its JSON.
  if (r && typeof r === 'object') return JSON.stringify(r);
  return undefined;
}
