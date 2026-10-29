// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Serves the chat variant's sample page on http://localhost:8080, for this machine only.
//
//   npx cdk deploy ConnectHitlChat -c chat=true --outputs-file cdk-outputs.json
//   node scripts/serve-chat.mjs
//
// The stack has no public endpoint: this server starts the chat (StartChatContact) and reads its
// review status (GetContactAttributes) with your own AWS credentials, the same ones you deploy with.
// For a real website, do this in your own authenticated backend instead.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ConnectClient, GetContactAttributesCommand, StartChatContactCommand } from '@aws-sdk/client-connect';

const PORT = 8080;
const ORIGIN = `http://localhost:${PORT}`;
/** Chat duration passed to StartChatContact. */
const CHAT_DURATION_MINUTES = 60;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outputs = JSON.parse(readFileSync(join(root, 'cdk-outputs.json'), 'utf8')).ConnectHitlChat;
if (!outputs) throw new Error('cdk-outputs.json has no ConnectHitlChat outputs. Deploy with --outputs-file cdk-outputs.json first.');
const { InstanceId: instanceId, Region: region, ChatInboundFlowId: contactFlowId } = outputs;
const connect = new ConnectClient({ region });

const touchpoint = join(dirname(createRequire(import.meta.url).resolve('@amazon-connect-touchpoint/web/package.json')), 'lib/index.umd.js');
const files = {
  '/': [join(root, 'web/chat/index.html'), 'text/html'],
  '/app.js': [join(root, 'web/chat/app.js'), 'text/javascript'],
  '/vendor/touchpoint.umd.js': [touchpoint, 'text/javascript'],
  '/img/assistant.svg': [join(root, 'web/chat/img/assistant.svg'), 'image/svg+xml'],
};
/** chatRef -> contact ID, so the page only ever asks about its own chat. */
const chats = new Map();

const send = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

createServer(async (req, res) => {
  const path = new URL(req.url ?? '/', ORIGIN).pathname;
  try {
    if (path === '/config.json') return send(res, 200, { instanceId, region });
    if (path === '/start' || path === '/status') {
      // Only this page may use your credentials: refuse calls from other sites open in the browser.
      const origin = req.headers.origin ?? req.headers.referer ?? '';
      if (!origin.startsWith(ORIGIN)) return send(res, 403, { error: 'forbidden' });
    }
    if (req.method === 'POST' && path === '/start') {
      const chat = await connect.send(
        new StartChatContactCommand({
          InstanceId: instanceId,
          ContactFlowId: contactFlowId,
          ParticipantDetails: { DisplayName: 'Customer' },
          ChatDurationInMinutes: CHAT_DURATION_MINUTES,
          // The AI agent's rich content (chips, the review card) needs the JSON and interactive types.
          SupportedMessagingContentTypes: [
            'text/plain',
            'text/markdown',
            'application/json',
            'application/vnd.amazonaws.connect.message.interactive',
            'application/vnd.amazonaws.connect.message.interactive.response',
          ],
        }),
      );
      const chatRef = randomUUID();
      chats.set(chatRef, chat.ContactId);
      return send(res, 200, { chatRef, contactId: chat.ContactId, participantId: chat.ParticipantId, participantToken: chat.ParticipantToken });
    }
    if (req.method === 'GET' && path === '/status') {
      const contactId = chats.get(req.headers['x-chat-ref']);
      if (!contactId) return send(res, 404, { error: 'unknown chat' });
      const a = (await connect.send(new GetContactAttributesCommand({ InstanceId: instanceId, InitialContactId: contactId }))).Attributes ?? {};
      const status = a.decisionReady === 'true' ? 'decided' : a.reviewPending === 'true' ? 'pending' : 'none';
      // resume: whether the page should send the hidden choice (not when a person takes the chat over).
      return send(res, 200, { status, resume: status === 'decided' && a.decision !== 'take_over' });
    }
    const file = files[path];
    if (!file) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': file[1] }).end(readFileSync(file[0]));
  } catch (err) {
    console.error(err);
    send(res, 500, { error: err.name ?? 'error' });
  }
}).listen(PORT, 'localhost', () => console.log(`Chat sample on ${ORIGIN} (instance ${instanceId}, ${region})`));
