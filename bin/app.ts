#!/usr/bin/env node
// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import { App, Tags, Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AGENT_STACK_NAME, CHAT_STACK_NAME, REGION, STACK_NAME, TAGS } from '../lib/config';
import { HitlAgentStack } from '../lib/hitl-agent-stack';
import { HitlChatStack } from '../lib/hitl-chat-stack';
import { HitlDemoStack } from '../lib/hitl-demo-stack';

const app = new App();

// Account comes from your AWS credentials; region always comes from lib/config.ts.
const env = { region: REGION };

// Template-level data protection note (the README "Data protection" section has the detail).
const DATA_PROTECTION_NOTE =
  'Processes demo personal data (customer names, phone numbers, billing and dispute details). ' +
  'If you adapt it, you are responsible for GDPR and other applicable data protection and ' +
  'financial regulations; see the AWS shared responsibility model and https://aws.amazon.com/compliance/.';

// Step 1: the contact center.
const contactCenter = new HitlDemoStack(app, STACK_NAME, {
  env,
  description: `Human-in-the-loop refund approval demo on Amazon Connect: contact center. ${DATA_PROTECTION_NOTE}`,
  instanceAlias: app.node.tryGetContext('instanceAlias'),
});

// Step 3: AI agent, contact flows, phone number and callback (needs the step 2 API key).
new HitlAgentStack(app, AGENT_STACK_NAME, {
  env,
  description: `Human-in-the-loop refund approval demo on Amazon Connect: AI agent, flows, phone number, callback. ${DATA_PROTECTION_NOTE}`,
  contactCenter,
});

// Optional: the chat variant (README "Chat variant"). Only synthesized with `-c chat=true`.
if (app.node.tryGetContext('chat') === 'true') {
  new HitlChatStack(app, CHAT_STACK_NAME, {
    env,
    description: `Human-in-the-loop refund approval demo on Amazon Connect: chat variant. ${DATA_PROTECTION_NOTE}`,
    contactCenter,
  });
}

for (const [key, value] of Object.entries(TAGS)) {
  Tags.of(app).add(key, value);
}
Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

// Explicit synth so cdk-nag validation runs (and fails the synth on violations).
app.synth();
