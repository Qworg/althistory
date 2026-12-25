#!/usr/bin/env node
// Writes the settings local mode needs into timeline/.env.local and
// frontend/.env.local, for start-local.sh: node scripts/local-env.mjs <root>
//
// It only adds. A setting that has a value keeps it, and the rest of the file
// (comments, order, line endings) is left as it is, so a file you made yourself,
// with a model key say, gains what is missing, and a second run changes nothing.
// It says which settings it added, never their values: one of them is the admin
// key. Both files are checked before either is written, so a file it cannot
// deal with leaves both as they were.
//
// A blank setting counts as missing. The new line goes at the end, where it
// wins: the last line for a name is the one that is read.

import { randomBytes } from 'node:crypto'
import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { envReader } from './read-env.mjs'

/** The key earlier versions of start-local.sh wrote into every install. It is in the repository. */
const PUBLIC_KEY = 'ak_althistory_local_dev_admin_key'

/**
 * A key of this app's. Only such a key is copied from one file to the other:
 * what the frontend's file holds is served to every browser, and a key of some
 * other service, put under the wrong name, must not go there.
 */
const isAppKey = (value) => /^ak_[\w-]+$/.test(value)

const colour = (code) => (text) => `\x1b[${code}m${text}\x1b[0m`
const yellow = colour('1;33')
const red = colour('0;31')

const readText = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '')

/** `.env.local` in a package, with what the weaker `.env` beside it says. */
function open(root, name, parse) {
  const file = path.join(root, name, '.env.local')
  const text = readText(file)
  const own = parse(text)
  const base = parse(readText(path.join(root, name, '.env')))
  return {
    file,
    label: `${name}/.env.local`,
    exists: existsSync(file),
    text,
    parse,
    own: (key) => own[key]?.trim() || '',
    base: (key) => base[key]?.trim() || '',
    // What is in effect: a line in .env.local wins, a blank one too.
    value: (key) => (key in own ? own[key] : (base[key] ?? '')).trim(),
  }
}

const isTrue = (value) => ['true', '1', 'yes'].includes(value.toLowerCase())

/**
 * Whether timeline/.env sets up cloud mode, rather than being a copy of the
 * example, which says false to local mode but does not confirm the deployment.
 */
const isCloudSetup = (env) =>
  !isTrue(env.base('LOCAL_EXECUTION_ENABLED')) &&
  isTrue(env.base('CLOUD_SINGLE_REPLICA_STATE')) &&
  env.base('NEO4J_URI') !== ''

/**
 * The number of the file's line for a setting that is not what is read for it,
 * or 0: a line the reader skips, or a value that a later blank line hides.
 * Adding the setting would then override something a person wrote.
 */
function unreadLine(env, name) {
  const begins = new RegExp(`^\\s*(?:export\\s+)?${name}(?![\\w.-])`)
  const lines = env.text.split(/\r\n?|\n/)
  return lines.findIndex((line) => begins.test(line) && env.parse(line)[name]?.trim() !== '') + 1
}

/** The text to add to a file for some settings, once it is sure that it can be added. */
function planned(env, settings) {
  const names = Object.keys(settings)
  if (names.length === 0) return { env, names, settings, addition: '' }
  const refuse = (why) => {
    throw new Error(`${env.label} ${why}. No file was changed. It still needs: ${names.join(', ')}.`)
  }

  if (env.text.includes('\0')) refuse('is not UTF-8 text, so its settings are not read. Save it as UTF-8 and run this again')
  const unread = names.filter((name) => unreadLine(env, name))
  if (unread.length > 0) {
    const where = unread.map((name) => `${name} (line ${unreadLine(env, name)})`).join(', ')
    refuse(`has a line for ${where} that is not what is read for it. Leave one line, NAME=value, and run this again`)
  }

  const eol = env.text.includes('\r\n') ? '\r\n' : '\n'
  const lines = names.map((name) => `${name}=${settings[name]}${eol}`).join('')
  const addition = env.text === '' || env.text.endsWith('\n') ? lines : eol + lines
  // A line the file leaves open (a quote that never closes) could swallow the new ones.
  const before = env.parse(env.text)
  const after = env.parse(env.text + addition)
  const wrong = Object.entries({ ...before, ...settings }).some(([name, value]) => after[name] !== value)
  if (wrong) refuse('cannot be added to (is a quote left open?). Close it and run this again')

  if (!env.exists && isLink(env.file)) refuse('is a link to a file that is not there. Make that file, or remove the link, and run this again')
  const folder = path.dirname(env.file)
  if (!existsSync(folder)) refuse('cannot be made: its folder is not there')
  const target = env.exists ? env.file : folder
  if (!isWritable(target)) {
    const mode = (statSync(target).mode & 0o777).toString(8)
    refuse(`cannot be ${env.exists ? '' : 'made: its folder cannot be '}written (mode ${mode}). Make it writable (chmod u+w) and run this again`)
  }
  return { env, names, settings, addition }
}

function isLink(file) {
  try {
    return lstatSync(file).isSymbolicLink()
  } catch {
    return false
  }
}

function isWritable(file) {
  if ((statSync(file).mode & 0o200) === 0) return false
  try {
    accessSync(file, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Take a file away from everyone but its owner, whose own access stays as it is: it holds the admin key. */
function makePrivate(env) {
  const mode = statSync(env.file).mode & 0o777
  if ((mode & 0o077) === 0) return
  const wanted = mode & 0o700
  try {
    chmodSync(env.file, wanted)
  } catch {
    // Said below.
  }
  if ((statSync(env.file).mode & 0o777) === wanted) {
    console.log(`Made ${env.label} readable by you only (mode ${wanted.toString(8)}).`)
  } else {
    console.log(yellow(`Could not make ${env.label} readable by you only: it holds the admin key.`))
  }
}

/** Write what was planned, into a file that only its owner reads before the key is in it. */
function add({ env, names, settings, addition }) {
  if (env.exists) makePrivate(env)
  if (names.length === 0) {
    console.log(`${env.label} has every setting local mode needs; nothing added.`)
  } else if (env.exists) {
    appendFileSync(env.file, addition)
    console.log(yellow(`Added ${names.join(', ')} to ${env.label}. What it already had is unchanged.`))
  } else {
    writeFileSync(env.file, addition, { mode: 0o600, flag: 'wx' })
    console.log(yellow(`Created ${env.label} with ${names.join(', ')}.`))
  }

  const overridden = names.filter((name) => env.base(name) && env.base(name) !== settings[name])
  if (overridden.length > 0) {
    const weaker = env.label.replace(/\.local$/, '')
    console.log(yellow(`Note: ${weaker} has another value for ${overridden.join(', ')}. The one in ${env.label} is now used instead.`))
  }
}

function main(root) {
  const parse = envReader(root)
  const backend = open(root, 'timeline', parse)
  const frontend = open(root, 'frontend', parse)

  // One key for both halves: the backend registers it, the frontend sends it.
  const sent = frontend.value('VITE_API_KEY')
  const key = backend.value('ADMIN_API_KEY') || (isAppKey(sent) ? sent : `ak_${randomBytes(32).toString('hex')}`)

  const missing = (env, settings) =>
    Object.fromEntries(Object.entries(settings).filter(([name]) => !env.value(name)))

  // A .env.local someone made beside a working cloud setup in .env: that stays
  // in charge. Otherwise only .env.local counts for the mode, since a .env
  // copied from the example says false, and this script runs local mode.
  const keepsCloud = backend.exists && !backend.own('LOCAL_EXECUTION_ENABLED') && isCloudSetup(backend)

  const plans = [
    planned(backend, {
      ...(backend.own('LOCAL_EXECUTION_ENABLED') || keepsCloud ? {} : { LOCAL_EXECUTION_ENABLED: 'true' }),
      ...missing(backend, { ...(keepsCloud ? {} : { LOCAL_DATA_DIR: './data' }), ADMIN_API_KEY: key }),
    }),
    // A relative API address, so a browser elsewhere on a tailnet goes through Vite's proxy.
    planned(
      frontend,
      missing(frontend, { ...(isAppKey(key) ? { VITE_API_KEY: key } : {}), VITE_API_BASE_URL: '/api' })
    ),
  ]
  plans.forEach(add)

  const mode = backend.own('LOCAL_EXECUTION_ENABLED')
  if (keepsCloud || (mode && !isTrue(mode))) {
    const by = keepsCloud ? 'timeline/.env' : backend.label
    console.log(yellow(`Note: ${by} turns local mode off (LOCAL_EXECUTION_ENABLED), so the backend needs Neo4j and Redis.`))
    if (keepsCloud) console.log(yellow('  To use local mode instead, put LOCAL_EXECUTION_ENABLED=true in timeline/.env.local.'))
  }

  if (!sent && !isAppKey(key)) {
    console.log(yellow('Note: ADMIN_API_KEY in timeline/ does not look like a key of this app (ak_, then letters or digits),'))
    console.log(yellow('  so it was not copied to frontend/.env.local, which every browser can read. If it is a key of'))
    console.log(yellow('  something else, remove it and run this again. If it is for this app, set VITE_API_KEY there yourself.'))
  }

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
