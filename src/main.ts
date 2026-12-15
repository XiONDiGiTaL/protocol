import { redactError, runAction } from './action.js';

runAction({ env: process.env, eventName: process.env.GITHUB_EVENT_NAME })
  .then((result) => {
    if (result.mode === 'skip') {
      process.stdout.write(`[protocol:info] ${result.reason ?? 'Skipped.'}\n`);
    }
  })
  .catch((error: unknown) => {
    process.stderr.write(`[protocol:error] ${redactError(error, process.env)}\n`);
    process.exitCode = 1;
  });
