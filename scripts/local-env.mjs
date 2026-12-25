#!/usr/bin/env node
// Writes the settings local mode needs into timeline/.env.local and
// frontend/.env.local, for start-local.sh: node scripts/local-env.mjs <root>
//
// It only adds. A setting that has a value keeps it, and the rest of the file
// (comments, order, line endings) is left as it is, so a file you made yourself,
// with a model key say, gains what is missing, and a second run changes nothing.
// It says which settings it added, never their values: one of them is the admin
// key.
//
// A blank setting counts as missing. The new line goes at the end, where it
// wins: the last line for a name is the one that is read.

import { randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'

/** The key earlier versions of start-local.sh wrote into every install. It is in the repository. */
const PUBLIC_KEY = 'ak_althistory_local_dev_admin_key'

const colour = (code) => (text) => `\x1b[${code}m${text}\x1b[0m`
const yellow = colour('1;33')
const red = colour('0;31')

const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')
const parse = (text) => parseEnv(text.replace(/^\uFEFF/, ''))

/** A value as a line holds it: quoted when it has a character that means something there. */
const written = (value) => (/^[\w./:+=@-]*$/.test(value) ? value : `'${value}'`)

/** `.env.local` in a package, with what the weaker `.env` beside it says. */
function open(root, name) {
  const file = path.join(root, name, '.env.local')
  const text = readText(file)
  const own = parse(text)
  const base = parse(readText(path.join(root, name, '.env')))
  return {
    file,
    label: `${name}/.env.local`,
    text,
    own: (key) => own[key]?.trim() || '',
    value: (key) => own[key]?.trim() || base[key]?.trim() || '',
  }
}

/** Add the settings at the end of the file, or make it, readable by its owner only. */
function add(env, settings) {
  const names = Object.keys(settings)
  const isNew = !existsSync(env.file)
  if (names.length > 0) {
    const eol = env.text.includes('\r\n') ? '\r\n' : '\n'
    const lines = names.map((name) => `${name}=${written(settings[name])}${eol}`).join('')
    const addition = env.text === '' || env.text.endsWith('\n') ? lines : eol + lines

    // A line the file leaves open (a quote that never closes) could swallow
    // the new ones, and every run would then add them again.
    const after = parse(env.text + addition)
    if (names.some((name) => after[name] !== settings[name])) {
      throw new Error(`${env.label} cannot be read as settings (is a quote left open?). Add to it by hand: ${names.join(', ')}`)
    }
    if (isNew) writeFileSync(env.file, addition, { mode: 0o600 })
    else appendFileSync(env.file, addition)
    console.log(
      isNew
        ? yellow(`Created ${env.label} with ${names.join(', ')}.`)
        : yellow(`Added ${names.join(', ')} to ${env.label}. What it already had is unchanged.`)
    )
  } else {
    console.log(`${env.label} has every setting local mode needs; nothing added.`)
  }
  // It holds the admin key, whoever made it.
  if (existsSync(env.file) && (statSync(env.file).mode & 0o777) !== 0o600) {
    try {
      chmodSync(env.file, 0o600)
      if ((statSync(env.file).mode & 0o777) === 0o600) console.log(`Made ${env.label} readable by you only (mode 600).`)
    } catch {
      console.log(yellow(`Could not make ${env.label} readable by you only (mode 600): it holds the admin key.`))
    }
  }
}

function main(root) {
  const backend = open(root, 'timeline')
  const frontend = open(root, 'frontend')

  // One key for both halves: the backend registers it, the frontend sends it.
  const key =
    backend.value('ADMIN_API_KEY') || frontend.value('VITE_API_KEY') || `ak_${randomBytes(32).toString('hex')}`

  const missing = (env, settings) =>
    Object.fromEntries(Object.entries(settings).filter(([name]) => !env.value(name)))

  add(backend, {
    // Only .env.local counts here: a .env copied from the example says false,
    // and this script runs local mode.
    ...(backend.own('LOCAL_EXECUTION_ENABLED') ? {} : { LOCAL_EXECUTION_ENABLED: 'true' }),
    ...missing(backend, { LOCAL_DATA_DIR: './data', ADMIN_API_KEY: key }),
  })
  // A relative API address, so a browser elsewhere on a tailnet goes through Vite's proxy.
  add(frontend, missing(frontend, { VITE_API_KEY: key, VITE_API_BASE_URL: '/api' }))

  const mode = backend.own('LOCAL_EXECUTION_ENABLED').toLowerCase()
  if (mode && !['true', '1', 'yes'].includes(mode)) {
    console.log(
      yellow('Note: timeline/.env.local turns local mode off (LOCAL_EXECUTION_ENABLED), so the backend needs Neo4j and Redis.')
    )
  }

  const sent = frontend.value('VITE_API_KEY')
  if (sent && sent !== key) {
    console.log(yellow('Note: VITE_API_KEY in frontend/ is not the ADMIN_API_KEY in timeline/. Both were left as they are.'))
    console.log(yellow('  If the app is refused with 401, delete the VITE_API_KEY line and run this again: it then gets the same key.'))
  }

  if (key === PUBLIC_KEY) {
    console.log(red('Warning: this install uses the shared default admin key, which is public.'))
    console.log(red('  Anyone who can reach the backend can use it. To replace it, stop the'))
    console.log(red('  servers, delete the ADMIN_API_KEY line of timeline/.env.local, the'))
    console.log(red('  VITE_API_KEY line of frontend/.env.local and timeline/data/keys/keys.json'))
    console.log(red('  (this also deletes any other API keys), and rerun.'))
  }
}

try {
  main(path.resolve(process.argv[2] ?? '.'))
} catch (error) {
  console.error(red(`Could not prepare the settings: ${error instanceof Error ? error.message : error}`))
  process.exitCode = 1
}
