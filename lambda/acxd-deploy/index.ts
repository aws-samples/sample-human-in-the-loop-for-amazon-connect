// Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * Custom resource: deploys the AI conversation into the Agentic CX Designer application.
 *
 * 1. Reads the API key and workspace ID from Secrets Manager (README step 2).
 * 2. Checks the workspace and finds the application by name.
 * 3. Creates any missing context variables.
 * 4. Creates or updates the flow.
 * 5. Sets the application's language, flows and welcome flow.
 * 6. Builds the application and deploys the build to the environment.
 *
 * Returns WorkspaceId, ApplicationId and DeploymentAlias for the Connect flows.
 * On stack delete it leaves the application as it is (the customer created it).
 */
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  AgenticCXDesignerClient,
  CreateApplicationBuildCommand,
  CreateApplicationDeploymentCommand,
  CreateContextVariableCommand,
  CreateFlowCommand,
  CreateModalityCommand,
  GetApplicationBuildCommand,
  GetApplicationCommand,
  GetApplicationDeploymentCommand,
  GetFlowCommand,
  GetWorkspaceCommand,
  ListApplicationDeploymentsCommand,
  ListApplicationsCommand,
  ListContextVariablesCommand,
  ListModalitiesCommand,
  UpdateApplicationCommand,
  UpdateApplicationDeploymentCommand,
  UpdateFlowCommand,
  UpdateModalityCommand,
  type ModalitySchema,
} from 'amazon-connect-acxd-sdk';
import { CfnEvent, respond } from '../shared/cfn-response';

interface Props {
  SecretId: string;
  WorkspaceName: string;
  ApplicationName: string;
  Locale: string;
  Environment: string;
  FlowJson: string;
  ContextVariables: string[];
  /** Optional: custom modalities (id -> schema) the flow uses, created or updated before the flow. */
  ModalitiesJson?: string;
}

interface FlowDefinition {
  flowId: string;
  description?: string;
  untrained?: boolean;
  mainLanguageCode: string;
  languageCodes: string[];
  slotTypes: unknown[];
  metadata: Record<string, unknown>;
  nodes: Record<string, unknown>;
}

const POLL_MS = 5_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ msg, ...extra }));

async function loadSecret(secretId: string): Promise<{ apiKey: string; workspaceId: string }> {
  let secretString: string | undefined;
  try {
    secretString = (await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretId }))).SecretString;
  } catch (err) {
    if ((err as Error).name === 'ResourceNotFoundException') {
      throw new Error(`Secret ${secretId} not found. Complete README step 2 (Agentic CX Designer API key) first.`);
    }
    throw err;
  }
  const { apiKey, workspaceId } = JSON.parse(secretString ?? '{}') as { apiKey?: string; workspaceId?: string };
  if (!apiKey?.trim().startsWith('acxd_live_') || !workspaceId?.trim() || workspaceId.startsWith('REPLACE_WITH')) {
    throw new Error(
      `Secret ${secretId} still has placeholder values. Edit it with your apiKey and workspaceId (README step 2).`,
    );
  }
  return { apiKey: apiKey.trim(), workspaceId: workspaceId.trim() };
}

async function deploy(p: Props): Promise<Record<string, string>> {
  const { apiKey, workspaceId } = await loadSecret(p.SecretId);
  const client = new AgenticCXDesignerClient({ apiKey, workspaceId });
  const flow = JSON.parse(p.FlowJson) as FlowDefinition;

  // Workspace and application
  let workspaceName: string | undefined;
  try {
    workspaceName = (await client.send(new GetWorkspaceCommand({ workspaceId }))).name;
  } catch (err) {
    throw new Error(
      `The API key cannot open workspace ${workspaceId} (${(err as Error).name}). Check the key is not revoked, the ` +
        `workspaceId is right, and the programmatic user is Workspace administrator on "${p.WorkspaceName}".`,
    );
  }
  if (workspaceName !== p.WorkspaceName) {
    throw new Error(`Workspace ${workspaceId} is named "${workspaceName}", expected "${p.WorkspaceName}".`);
  }
  const apps = (await client.send(new ListApplicationsCommand({ maxResults: 100 }))).items ?? [];
  const appId = apps.find((a) => a.name === p.ApplicationName)?.applicationId;
  if (!appId) {
    throw new Error(`No application named "${p.ApplicationName}" in "${p.WorkspaceName}". Create it (README step 2).`);
  }
  log('found application', { workspaceId, applicationId: appId });

  // Context variables (create missing ones; existing ones are left as they are)
  const existing = new Set(((await client.send(new ListContextVariablesCommand({}))).items ?? []).map((v) => v.name));
  for (const name of p.ContextVariables.filter((n) => !existing.has(n))) {
    await client.send(
      new CreateContextVariableCommand({
        name,
        schema: { type: 'string', isSensitive: false },
        disallowExternalModification: true,
      }),
    );
    log('created context variable', { name });
  }

  // Custom modalities (create or update), so the flow can reference them
  if (p.ModalitiesJson) {
    const modalities = JSON.parse(p.ModalitiesJson) as Record<string, ModalitySchema>;
    const have = new Set<string | undefined>();
    let nextToken: string | undefined;
    do {
      const page = await client.send(new ListModalitiesCommand({ nextToken }));
      for (const m of page.items ?? []) have.add(m.modalityId);
      nextToken = page.nextToken;
    } while (nextToken);
    for (const [modalityId, schema] of Object.entries(modalities)) {
      if (have.has(modalityId)) await client.send(new UpdateModalityCommand({ modalityIdentifier: modalityId, schema }));
      else await client.send(new CreateModalityCommand({ modalityId, schema }));
      log(have.has(modalityId) ? 'updated modality' : 'created modality', { modalityId });
    }
  }

  // Flow (create or update)
  const flowBody = {
    description: flow.description,
    untrained: flow.untrained,
    mainLanguageCode: p.Locale,
    languageCodes: [p.Locale],
    slotTypes: flow.slotTypes,
    metadata: flow.metadata,
    nodes: flow.nodes,
  } as Record<string, unknown>;
  let flowExists = true;
  try {
    await client.send(new GetFlowCommand({ flowIdentifier: flow.flowId }));
  } catch (err) {
    if ((err as Error).name !== 'ResourceNotFoundException') throw err;
    flowExists = false;
  }
  if (flowExists) {
    await client.send(new UpdateFlowCommand({ flowIdentifier: flow.flowId, ...flowBody } as never));
  } else {
    await client.send(new CreateFlowCommand({ flowId: flow.flowId, ...flowBody } as never));
  }
  log(flowExists ? 'updated flow' : 'created flow', { flowId: flow.flowId });

  // Application: language, flows and the welcome flow
  const app = await client.send(new GetApplicationCommand({ applicationIdentifier: appId }));
  const settings = (app.settings ?? {}) as Record<string, unknown>;
  // SDK member names (welcome, fallback, unknown...) map to "ACXD.Welcome" etc. on the wire.
  const defaultFlows = (settings.defaultFlows ?? {}) as Record<string, unknown>;
  await client.send(
    new UpdateApplicationCommand({
      applicationIdentifier: appId,
      flows: [{ flowId: flow.flowId }],
      settings: {
        ...settings,
        languageCode: p.Locale,
        languageCodes: [p.Locale],
        languageSettings: [{ languageCode: p.Locale, useLex3pAsr: false }],
        defaultFlows: { ...defaultFlows, welcome: { flowId: flow.flowId } },
      },
    } as never),
  );
  // Check the welcome flow really points at our flow before building.
  const updated = await client.send(new GetApplicationCommand({ applicationIdentifier: appId }));
  const welcome = ((updated.settings?.defaultFlows ?? {}) as { welcome?: { flowId?: string } }).welcome?.flowId;
  if (welcome !== flow.flowId) {
    throw new Error(`Application welcome flow is "${welcome}" after update, expected "${flow.flowId}".`);
  }
  log('updated application settings', { locale: p.Locale, welcomeFlow: welcome });

  // Build
  const build = (await client.send(
    new CreateApplicationBuildCommand({ applicationIdentifier: appId, description: 'Deployed by CloudFormation' }),
  )) as unknown as { buildId: string; status?: string };
  let buildStatus = build.status;
  while (buildStatus !== 'BUILT') {
    if (buildStatus && /FAIL|ERROR/i.test(buildStatus)) throw new Error(`Build ${build.buildId} failed: ${buildStatus}`);
    await sleep(POLL_MS);
    buildStatus = (
      (await client.send(
        new GetApplicationBuildCommand({ applicationIdentifier: appId, buildIdentifier: build.buildId }),
      )) as unknown as { status?: string }
    ).status;
  }
  log('build ready', { buildId: build.buildId });

  // Deployment to the environment (update the existing one, or create it)
  const deployments = ((await client.send(new ListApplicationDeploymentsCommand({ applicationIdentifier: appId }))).items ??
    []) as Array<{ deploymentId?: string; environment?: string }>;
  const current = deployments.find((d) => d.environment === p.Environment);
  const common = {
    applicationIdentifier: appId,
    buildIdentifier: build.buildId,
    environment: p.Environment,
    languageCodes: [p.Locale],
    description: 'Deployed by CloudFormation',
  };
  const started = (await (current?.deploymentId
    ? client.send(new UpdateApplicationDeploymentCommand({ ...common, deploymentIdentifier: current.deploymentId } as never))
    : client.send(new CreateApplicationDeploymentCommand(common as never)))) as unknown as {
    deploymentId: string;
    deploymentStatus?: string;
    deploymentAlias?: string;
  };
  let deployment = started;
  while (deployment.deploymentStatus !== 'deployed') {
    if (deployment.deploymentStatus && /fail|error/i.test(deployment.deploymentStatus)) {
      throw new Error(`Deployment ${deployment.deploymentId} failed: ${deployment.deploymentStatus}`);
    }
    await sleep(POLL_MS);
    deployment = (await client.send(
      new GetApplicationDeploymentCommand({ applicationIdentifier: appId, deploymentIdentifier: started.deploymentId }),
    )) as unknown as typeof started;
  }
  if (!deployment.deploymentAlias) throw new Error(`Deployment ${deployment.deploymentId} has no alias.`);
  log('deployed', { deploymentId: deployment.deploymentId, environment: p.Environment });

  return { WorkspaceId: workspaceId, ApplicationId: appId, DeploymentAlias: deployment.deploymentAlias, BuildId: build.buildId };
}

export const handler = async (event: CfnEvent<Props>): Promise<void> => {
  log('event', { requestType: event.RequestType, logicalResourceId: event.LogicalResourceId });
  try {
    if (event.RequestType === 'Delete') {
      await respond(event, 'SUCCESS', { reason: 'Application left in place' });
      return;
    }
    const data = await deploy(event.ResourceProperties);
    await respond(event, 'SUCCESS', { physicalResourceId: `${data.WorkspaceId}/${data.ApplicationId}`, data, reason: 'OK' });
  } catch (err) {
    console.error(err);
    await respond(event, 'FAILED', { reason: (err as Error).message ?? String(err) });
  }
};
