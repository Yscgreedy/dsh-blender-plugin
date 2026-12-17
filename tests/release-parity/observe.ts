import { pathToFileURL } from 'node:url'
import type * as Engine from '../../runtime/engine.js'
import type { Provenance } from '../../runtime/foundation/evidence-types.js'

function stableProvenance(p: Provenance) {
  const disk = p.diskVerdict
  return {
    pluginVersion: p.pluginVersion,
    hashAlgo: p.hashAlgo,
    catalogHash: p.catalogHash,
    families: p.families,
    opsCount: p.opsCount,
    toolDetailKeys: p.toolDetailKeys,
    commandCatalogKeys: p.commandCatalogKeys,
    disk: disk && {
      ok: disk.ok,
      matchesLoadedCatalog: disk.matchesLoadedCatalog,
      catalogHash: disk.catalogHash,
      families: disk.families,
      opsCount: disk.opsCount,
      pluginVersion: disk.pluginVersion,
    },
  }
}

function catalog(engine: typeof Engine, query: unknown) {
  const { provenance, ...payload } = engine.catalogPayload(query)
  // The status line reports each process's own loaded/disk paths and hashes.
  // Exclude only that line, not the catalog text or its content fingerprint.
  if (typeof payload.text === 'string')
    payload.text = payload.text
      .split('\n')
      .filter((line) => !/^(目录自证：|⚠ 目录自证 FAIL：)/u.test(line))
      .join('\n')
  return { ...payload, provenance: stableProvenance(provenance as Provenance) }
}

export function observe(engine: typeof Engine, routes: readonly string[]) {
  const tools = engine.MODEL_FACING_TOOLS
  const forms = [
    {},
    { format: 'json' },
    { family: 'sculpt' },
    { full: true },
    { handoff: true },
    { classes: true },
    { verify: true },
    ...tools.map((tool) => ({ tool })),
  ]
  return {
    exports: Object.keys(engine).sort(),
    version: engine.PLUGIN_VERSION,
    fingerprint: engine.catalogFingerprint(),
    families: engine.PLAN_CATALOG,
    commands: engine.COMMAND_CATALOG,
    tools,
    toolDetail: engine.TOOL_DETAIL,
    toolMap: engine.PLAN_TOOL_MAP,
    gateFlags: engine.GATE_FLAGS,
    flagsCode: engine.FLAGS_CODE,
    classGuide: engine.MODELING_CLASS_GUIDE,
    pathGuard: engine.PATH_GUARD,
    routes,
    payloads: forms.map((form) => catalog(engine, form)),
    opNames: engine.planOpNames(),
    suggestion: engine.planOpSuggestion('nonsense_op'),
    channelHint: engine.planOpCrossChannelHint('headless'),
    classGuideStats: engine.classGuideStats(),
    handoff: engine.renderHandoff(),
    classText: engine.renderClassText(engine.MODELING_CLASS_GUIDE[0]),
    readOnlyOps: engine.PLAN_READ_ONLY_OPS,
    readOnly: [...engine.PLAN_READ_ONLY].sort(),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const enginePath = new URL('../../lib/runtime/engine.js', import.meta.url).href
  const routesPath = new URL('../../lib/runtime/http/routes/index.js', import.meta.url).href
  const engine: typeof Engine = await import(enginePath)
  const { CONTRACT_ROUTES } = await import(routesPath)
  process.stdout.write(JSON.stringify(observe(engine, CONTRACT_ROUTES)))
}
