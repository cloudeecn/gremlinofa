import { main } from './main';
import { readSecret } from './secretPrompt';

// node:sqlite still announces itself as experimental on every run. The tools
// only read with it, so keep that one line out of the output and let every
// other warning through.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const message = typeof warning === 'string' ? warning : warning.message;
  if (message.includes('SQLite is an experimental feature')) return;
  (emitWarning as (...args: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

process.exitCode = await main(process.argv.slice(2), {
  out: line => console.log(line),
  err: line => console.error(line),
  env: process.env,
  // The prompt goes to stderr so redirecting stdout captures only results.
  readSecret: prompt => readSecret(process.stdin, process.stderr, prompt),
});
