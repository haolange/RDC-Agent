import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
require('./register-ts-source.cjs');

const { AGENT_ROLES } = require('../src/shared/constants/agents.ts');
const { canonicalAgentModelId, splitCanonicalAgentModelId } = require('../src/shared/utils/agentModelRoute.ts');
const { AgentManifestService } = require('../src/main/settings/agent-manifests/AgentManifestService.ts');
const { RESERVED_AGENT_IDS, isReservedAgentId } = require('../src/main/settings/settings-core/reservedAgentIds.ts');
const { AgentSlotRegistry } = require('../src/main/agent-runtime/orchestration/AgentSlotRegistry.ts');

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function route(agentId, providerId, modelId) {
  return { agentId, providerId, modelId };
}

function agentDraft(overrides) {
  return {
    id: overrides.id,
    fileName: overrides.fileName ?? `${overrides.id}.agent.md`,
    name: overrides.name ?? overrides.id,
    description: overrides.description ?? 'Custom profile used by settings regression checks.',
    argumentHint: overrides.argumentHint ?? 'Describe the task for this custom profile',
    target: 'rdc-agent',
    icon: overrides.icon ?? 'spark',
    accent: overrides.accent ?? '#33d1ff',
    disableModelInvocation: false,
    userInvocable: overrides.userInvocable ?? true,
    tools: overrides.tools ?? ['read'],
    skills: [],
    mcpServers: [],
    agents: overrides.agents ?? ['edit'],
    handoffs: overrides.handoffs ?? [],
    metadata: {},
    instructions: overrides.instructions ?? 'Use the custom profile instructions.',
    enabled: overrides.enabled ?? true,
  };
}

function writeCustomManifest(filePath, options = {}) {
  fs.writeFileSync(
    filePath,
    `---
name: ${options.name ?? 'Custom Browser Use Agent'}
description: ${options.description ?? 'A custom user-invocable profile for regression checks.'}
argument-hint: Describe the custom browser-use task
target: rdc-agent
icon: spark
accent: "#33d1ff"
disable-model-invocation: false
user-invocable: true
enabled: true
tools:
  - read
  - search
agents:
  - edit
handoffs:
  - label: Continue in Edit
    agent: edit
    prompt: Continue with the implementation evidence.
---

Follow the custom profile instructions and report runtime evidence.
`,
    'utf8',
  );
}

async function main() {
  const validRoutes = AGENT_ROLES.map((agentId) => route(agentId, 'ollama', 'llama3'));
  const customAgentId = 'custom-browser-use-agent';

  assert(
    canonicalAgentModelId('deepseek', 'deepseek-chat') === 'deepseek:deepseek-chat',
    'Canonical model id should be providerId:modelId.',
  );
  const splitRoute = splitCanonicalAgentModelId('deepseek:deepseek-chat');
  assert(splitRoute?.providerId === 'deepseek', 'Canonical parser should recover provider id.');
  assert(splitRoute?.modelId === 'deepseek-chat', 'Canonical parser should recover model id.');
  assert(splitCanonicalAgentModelId('deepseek') === null, 'Canonical parser should reject missing model id.');
  assert(splitCanonicalAgentModelId(':deepseek-chat') === null, 'Canonical parser should reject missing provider id.');

  assert(
    isReservedAgentId('ask') && isReservedAgentId('plan') && isReservedAgentId('edit'),
    'ask/plan/edit must remain reserved ids.',
  );
  assert(
    isReservedAgentId('ask_agent') && isReservedAgentId('triage-agent'),
    'Old specialist aliases must remain reserved.',
  );
  assert(!isReservedAgentId('general') && !isReservedAgentId('debugger'), 'Four builtins must not be reserved.');
  assert(RESERVED_AGENT_IDS.has('rdc-debugger'), 'Reserved set must include old specialist ids.');

  const slots = new AgentSlotRegistry();
  slots.initializeDefaults();
  slots.configureAgent('general', { modelProvider: 'general-provider', modelName: 'general-model' });
  const customConfig = slots.getOrCreateAgentConfig(customAgentId);
  assert(customConfig.agentId === customAgentId, 'Custom Agent config must preserve its own id.');
  assert(
    customConfig.modelProvider === '' && customConfig.modelName === '',
    'A missing custom route must not inherit General or a default model.',
  );
  slots.applyLlmConfig([route(customAgentId, 'ollama', 'llama3')]);
  assert(
    slots.getAgentConfig(customAgentId)?.modelProvider === 'ollama' &&
      slots.getAgentConfig(customAgentId)?.modelName === 'llama3',
    'Custom Agent config must use its explicit compiled route.',
  );
  slots.applyLlmConfig([]);
  assert(
    slots.getAgentConfig(customAgentId)?.modelProvider === '' && slots.getAgentConfig(customAgentId)?.modelName === '',
    'Removing a compiled route must leave the custom Agent unconfigured.',
  );

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rdc-agent-settings-agents-'));
  try {
    const agentsPath = path.join(tempRoot, 'agents');
    const instructionsPath = path.join(tempRoot, 'RDC.md');
    fs.mkdirSync(agentsPath, { recursive: true });
    const customManifestPath = path.join(agentsPath, `${customAgentId}.agent.md`);
    writeCustomManifest(customManifestPath);

    const manifestService = new AgentManifestService();
    manifestService.bindAgentModelSettings(() => ({
      default: {},
      byAgent: {
        [customAgentId]: { model: canonicalAgentModelId('ollama', 'llama3') },
        'custom-invalid-route-agent': { model: canonicalAgentModelId('ollama', 'missing-model') },
      },
    }));
    const manifestSettings = manifestService.getSettings({ agentsPath, instructionsPath });
    const customDefinition = manifestSettings.definitions.find((definition) => definition.id === customAgentId);
    assert(customDefinition, 'Agent manifest settings should load a safe custom .agent.md profile.');
    assert(customDefinition.userInvocable === true, 'Custom profile should preserve user-invocable status.');
    assert(
      customDefinition.tools.includes('read') && customDefinition.tools.includes('search'),
      'Custom profile should preserve declared tools.',
    );
    assert(
      customDefinition.handoffs.some((handoff) => handoff.agent === 'edit'),
      'Custom profile should preserve handoff definitions.',
    );

    const routeSettings = manifestService.routesFromDefinitions(validRoutes, manifestSettings.definitions);
    const customRoute = routeSettings.find((entry) => entry.agentId === customAgentId);
    assert(
      customRoute?.providerId === 'ollama' && customRoute.modelId === 'llama3',
      'A custom Agent route must come from its Settings → Agents model.',
    );
    for (const agentId of AGENT_ROLES) {
      assert(
        routeSettings.some((entry) => entry.agentId === agentId),
        `Routes should retain built-in Agent route ${agentId}.`,
      );
    }

    const savedAgentId = 'custom-saved-agent';
    let mismatchRejected = false;
    try {
      await manifestService.saveDefinition(
        { agentsPath, instructionsPath },
        agentDraft({
          id: savedAgentId,
          fileName: 'wrong-file-name.agent.md',
        }),
      );
    } catch (error) {
      mismatchRejected = String(error instanceof Error ? error.message : error).includes(
        'AGENT_MANIFEST_FILENAME_MISMATCH',
      );
    }
    assert(mismatchRejected, 'Saving a profile whose file stem does not equal id must be rejected.');
    assert(
      !fs.existsSync(path.join(agentsPath, 'wrong-file-name.agent.md')),
      'Rejected filename mismatch must not write the submitted file name.',
    );
    assert(
      !fs.existsSync(path.join(agentsPath, `${savedAgentId}.agent.md`)),
      'Rejected filename mismatch must not write a different profile file.',
    );
    await manifestService.saveDefinition(
      { agentsPath, instructionsPath },
      agentDraft({
        id: savedAgentId,
        fileName: `${savedAgentId}.agent.md`,
      }),
    );
    manifestService.saveGlobalInstructions({ instructionsPath }, 'global custom instructions');
    assert(
      fs.existsSync(path.join(agentsPath, `${savedAgentId}.agent.md`)),
      'Saving a custom profile should write a safe id-based file name.',
    );
    const savedSettings = manifestService.getSettings({ agentsPath, instructionsPath });
    assert(
      savedSettings.definitions.some((definition) => definition.id === savedAgentId),
      'Saved custom profile should reload by custom id.',
    );

    const invalidRouteSettings = manifestService.routesFromDefinitions(
      [],
      [agentDraft({ id: 'custom-invalid-route-agent' })],
    );
    const invalidRoute = invalidRouteSettings.find((entry) => entry.agentId === 'custom-invalid-route-agent');
    assert(
      invalidRoute?.providerId === 'ollama' && invalidRoute.modelId === 'missing-model',
      'Settings must preserve an explicit route; EffectiveCatalog rejects unavailable models at execution time.',
    );

    const importPath = path.join(tempRoot, 'custom-imported-agent.agent.md');
    writeCustomManifest(importPath, { name: 'Custom Imported Agent' });

    const unknownFieldPath = path.join(agentsPath, 'custom-unknown-field-agent.agent.md');
    fs.writeFileSync(
      unknownFieldPath,
      fs.readFileSync(importPath, 'utf8').replace('icon: spark', 'model: [ollama:llama3]\nicon: spark'),
    );
    manifestService.revalidate();
    const unknownFieldSettings = manifestService.getSettings({ agentsPath, instructionsPath });
    assert(
      unknownFieldSettings.diagnostics.some(
        (issue) =>
          issue.code === 'resource.invalid' &&
          issue.sourcePath === unknownFieldPath &&
          issue.message.includes('unknown field(s): model'),
      ),
      'A manifest that declares a field outside its schema must stay inactive with a diagnostic naming the field.',
    );
    fs.rmSync(unknownFieldPath);
    manifestService.revalidate();
    const imported = await manifestService.importFile({ agentsPath, instructionsPath }, importPath);
    assert(imported.id === 'custom-imported-agent', 'Import should accept safe non-built-in .agent.md profiles.');

    fs.writeFileSync(
      path.join(agentsPath, 'ask.agent.md'),
      `---
id: leftover-ask
name: Leftover Ask
description: Surviving reserved filename used to assert user-scope diagnostics.
argument-hint: unused
target: rdc-agent
model: []
icon: spark
accent: "#33d1ff"
disable-model-invocation: false
user-invocable: true
enabled: true
tools:
  - read
agents: []
handoffs: []
---

Reserved historical filename.
`,
      'utf8',
    );
    writeCustomManifest(path.join(agentsPath, 'plan.agent.md'), { name: 'Historical Plan' });
    const reservedUserBytes = fs.readFileSync(path.join(agentsPath, 'plan.agent.md'));

    const projectRoot = path.join(tempRoot, 'project');
    const projectAgents = path.join(projectRoot, '.rdc-agent', 'agents');
    fs.mkdirSync(projectAgents, { recursive: true });
    writeCustomManifest(path.join(projectAgents, 'edit.agent.md'), { name: 'Project Edit' });
    writeCustomManifest(path.join(projectAgents, 'ask.agent.md'), { name: 'Project Ask' });

    manifestService.revalidate();
    const reservedSettings = manifestService.getSettings({ agentsPath, instructionsPath }, projectRoot);
    const effectiveIds = reservedSettings.definitions.map((definition) => definition.id);
    const userInvocableIds = reservedSettings.definitions
      .filter((definition) => definition.userInvocable)
      .map((definition) => definition.id);
    for (const illegalId of ['ask', 'plan', 'edit']) {
      assert(!effectiveIds.includes(illegalId), `Effective snapshot must not include reserved id ${illegalId}.`);
      assert(
        !userInvocableIds.includes(illegalId),
        `Settings/Composer user-invocable set must not include ${illegalId}.`,
      );
    }
    assert(
      reservedSettings.diagnostics.some(
        (entry) => entry.code === 'AGENT_ID_RESERVED_HISTORICAL' && entry.scope === 'user' && entry.agentId === 'ask',
      ),
      'User reserved historical ids must emit AGENT_ID_RESERVED_HISTORICAL.',
    );
    assert(
      reservedSettings.diagnostics.some(
        (entry) => entry.code === 'AGENT_ID_RESERVED_HISTORICAL' && entry.scope === 'project',
      ),
      'Project reserved historical ids must emit AGENT_ID_RESERVED_HISTORICAL.',
    );
    assert(
      fs.existsSync(path.join(projectAgents, 'edit.agent.md')),
      'Project reserved files must not be auto-deleted.',
    );
    assert(fs.existsSync(path.join(projectAgents, 'ask.agent.md')), 'Project reserved files must remain on disk.');
    assert(
      fs.readFileSync(path.join(agentsPath, 'plan.agent.md')).equals(reservedUserBytes),
      'Snapshot resolution must not mutate a reserved user file.',
    );
    assert(
      !fs.existsSync(path.join(agentsPath, '.seed-migration.json')),
      'Snapshot resolution must not create a migration marker.',
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log('[settings-agents] OK');
}

try {
  await main();
} catch (error) {
  console.error('[settings-agents] FAILED');
  console.error(error);
  throw error;
}
