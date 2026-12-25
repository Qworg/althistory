// How the backend reads an .env file, for scripts that run before it does.
//
// The backend reads with dotenv, and so does this when dotenv is installed.
// On a clone that has not been installed yet it applies dotenv's rule itself;
// timeline/src/tests/start-local.test.ts holds the two equal. Not Node's own
// `util.parseEnv`: it reads `KEY= ` (a blank after the `=`) as taking the next
// line for its value, so it can report one setting's value under another's name.

import { createRequire } from 'node:module'
import path from 'node:path'

const LINE =
  /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/gm

/** dotenv's reading of a file's text. */
export function readAsDotenv(text) {
  const settings = {}
  for (const [, name, raw = ''] of text.replace(/\r\n?/g, '\n').matchAll(LINE)) {
    const quote = raw.trim()[0]
    const value = raw.trim().replace(/^(['"`])([\s\S]*)\1$/gm, '$2')
    settings[name] = quote === '"' ? value.replace(/\\n/g, '\n').replace(/\\r/g, '\r') : value
  }
  return settings
}

/** The reader the backend in `root` uses. */
export function envReader(root) {
  try {
    return createRequire(path.join(root, 'timeline', 'package.json'))('dotenv').parse
  } catch {
    return readAsDotenv
  }
}
