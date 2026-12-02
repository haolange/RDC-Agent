import fs from 'node:fs';
import path from 'node:path';

const repoRoot = process.cwd();
const fail = (message) => {
  console.error(`[provider-system] ${message}`);
  process.exit(1);
};

const forbiddenSymbols = [
  'ProviderPresetRegistry',
  'createCanonicalProviderPresets',
  'ExecutionVariantRule',
  'FastCapability',
  'OneMillionContextCapability',
  'SeedModelDefinition',
  'CapabilityConstraint',
  'MediaRuntimeService',
  'adapter-not-implemented',
];
/** Product forbids media-generation capability surfaces; discovery deny globs may still mention them. */
const settingsTypes = fs.readFileSync(path.join(repoRoot, 'src/shared/types/settings.ts'), 'utf8');
if (settingsTypes.includes("'image-generation'") || settingsTypes.includes("'video-generation'")) {
  fail('settings.ts must not declare image/video generation capabilities');
}
if (/export type LlmProviderCategory\s*=[\s\S]*?\|\s*'image'/.test(settingsTypes)) {
  fail('settings.ts must not include LlmProviderCategory image');
}
const catalogSchema = fs.readFileSync(
  path.join(repoRoot, 'src/shared/provider-catalog/catalogManifestSchema.ts'),
  'utf8',
);
if (catalogSchema.includes("'image-generation'") || catalogSchema.includes("'video-generation'")) {
  fail('catalogManifestSchema must not declare image/video generation capabilities');
}
if (/category:\s*z\.enum\(\[[\s\S]*?'image'/.test(catalogSchema)) {
  fail('catalogManifestSchema must not allow category image');
}
if (/surfaceKind:\s*z\.enum\(\[[\s\S]*?'media'/.test(catalogSchema)) {
  fail('catalogManifestSchema must not allow surfaceKind media');
}
const compilerSource = fs.readFileSync(path.join(repoRoot, 'src/main/provider-catalog/catalogCompiler.ts'), 'utf8');
if (/image:\s*\[\s*'media'/.test(compilerSource) || compilerSource.includes("'image-generation'")) {
  fail('compiler must not compile image/media generation category shapes');
}
const llmConstants = fs.readFileSync(path.join(repoRoot, 'src/shared/constants/llm.ts'), 'utf8');
if (/id:\s*'image'/.test(llmConstants)) {
  fail('llm.ts must not expose catalog category image');
}
const scanRoots = ['src', 'scripts'];
const extensions = new Set(['.ts', '.tsx', '.mjs', '.cjs']);
const visit = (directory) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      visit(absolute);
      continue;
    }
    if (!extensions.has(path.extname(entry.name))) continue;
    const relative = path.relative(repoRoot, absolute).replaceAll('\\', '/');
    if (relative === 'scripts/check-provider-system.mjs') continue;
    const source = fs.readFileSync(absolute, 'utf8');
    for (const symbol of forbiddenSymbols) {
      if (source.includes(symbol)) fail(`${relative} reintroduced forbidden Catalog symbol ${symbol}`);
    }
  }
};
for (const root of scanRoots) visit(path.join(repoRoot, root));

const manifestRoot = path.join(repoRoot, 'src/shared/provider-catalog/manifests');
for (const directory of ['identities', 'profiles', 'surfaces']) {
  const files = fs.readdirSync(path.join(manifestRoot, directory));
  if (files.some((file) => path.extname(file) !== '.json')) {
    fail(`${directory} contains a non-JSON manifest`);
  }
}

const registrySource = fs.readFileSync(
  path.join(repoRoot, 'src/main/provider-catalog/ProviderCatalogRegistry.ts'),
  'utf8',
);
if (!registrySource.includes("from 'virtual:rdc-provider-catalog-index'")) {
  fail('ProviderCatalogRegistry must consume the compiled virtual index and lazy surface chunks');
}
for (const forbidden of ['manifestLoader', 'compileProviderCatalog(', 'src/shared/provider-catalog/manifests']) {
  if (registrySource.includes(forbidden))
    fail(`ProviderCatalogRegistry contains a source-manifest runtime fallback: ${forbidden}`);
}

console.log('[provider-system] compiled Catalog and manifest contracts passed.');
