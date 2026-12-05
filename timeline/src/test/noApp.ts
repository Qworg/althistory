/**
 * Where a CLI test looks for the running app: an address no app answers.
 *
 * Left to its default, the CLI probes `127.0.0.1:3000` and `[::1]:3000`
 * (`DEFAULT_APP_ADDRESSES`), so a developer's own app running there turned
 * `--direct` into `APP_RUNNING` and sent the other commands to that app: the
 * tests passed or failed with whatever was on the port. Port 1 is privileged,
 * so nothing a developer runs listens on it, and a probe fails at once.
 */
export const NO_APP_ADDRESS = 'http://127.0.0.1:1';

/** `runCLI`'s and `ExecutionContext`'s options for a test that must run without an app. */
export const noApp = { appAddresses: [NO_APP_ADDRESS] };
