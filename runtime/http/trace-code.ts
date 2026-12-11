import fsSync from 'node:fs'
import path from 'node:path'
import { isRecord } from '../foundation/json.js'

const SCRIPT_FILE_MAX_BYTES = 1_048_576

function inferCodeLang(route: string, explicitLang: string, filePath?: string): 'py' | 'js' {
  if (explicitLang === 'js') return 'js'
  if (explicitLang === 'py') return 'py'
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase()
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js'
    if (ext === '.py') return 'py'
  }
  return route === '/eval' ? 'js' : 'py'
}

function readScriptFileSnippet(filePath: string): string | null {
  try {
    const st = fsSync.statSync(filePath)
    if (!st.isFile() || st.size > SCRIPT_FILE_MAX_BYTES) return null
    return fsSync.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

export function extractCodePayload(
  route: string,
  payload: Record<string, unknown>,
): { text: string | null; lang: 'py' | 'js' | 'recipe' | null } {
  const explicitLang = typeof payload.lang === 'string' ? payload.lang.trim().toLowerCase() : ''
  if (payload.recipe !== undefined && payload.recipe !== null) {
    const serialized =
      typeof payload.recipe === 'string' ? payload.recipe : JSON.stringify(payload.recipe)
    return { text: serialized, lang: 'recipe' }
  }
  const params = isRecord(payload.params) ? payload.params : null
  const rawCode =
    typeof payload.code === 'string'
      ? payload.code
      : typeof payload.script === 'string'
        ? payload.script
        : params && typeof params.code === 'string'
          ? params.code
          : params && typeof params.script === 'string'
            ? params.script
            : null
  if (rawCode !== null) {
    return { text: rawCode, lang: inferCodeLang(route, explicitLang) }
  }
  const scriptFileRaw =
    typeof payload.script_file === 'string'
      ? payload.script_file
      : typeof payload.scriptFile === 'string'
        ? payload.scriptFile
        : params && typeof params.script_file === 'string'
          ? params.script_file
          : params && typeof params.scriptFile === 'string'
            ? params.scriptFile
            : ''
  const scriptFile = scriptFileRaw.trim()
  if (scriptFile) {
    const text = readScriptFileSnippet(scriptFile)
    if (text !== null) {
      return { text, lang: inferCodeLang(route, explicitLang, scriptFile) }
    }
  }
  return { text: null, lang: null }
}
