import type { Readable, Writable } from 'node:stream';

/** The slice of `process.stdin` the prompt needs; a pipe has no `setRawMode`. */
export type SecretInput = Readable & { isTTY?: boolean; setRawMode?(raw: boolean): unknown };

export class PromptAborted extends Error {
  constructor() {
    super('Aborted.');
  }
}

/**
 * Read one line of secret input. On a terminal it prompts and reads without
 * echo, the way a password prompt does. When input is piped it takes the first
 * line as given, so `pass show gremlin | gremlin-tools ...` works too.
 * Resolves to '' when the input ends without a line.
 */
export function readSecret(input: SecretInput, output: Writable, prompt: string): Promise<string> {
  return input.isTTY && input.setRawMode ? readHidden(input, output, prompt) : readFirstLine(input);
}

async function readFirstLine(input: Readable): Promise<string> {
  let buffered = '';
  for await (const chunk of input) {
    buffered += String(chunk);
    const lineEnd = buffered.indexOf('\n');
    if (lineEnd !== -1) return buffered.slice(0, lineEnd).trim();
  }
  return buffered.trim();
}

function readHidden(input: SecretInput, output: Writable, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let typed = '';
    output.write(prompt);
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.resume();

    const settle = (finish: () => void) => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.setRawMode?.(false);
      input.pause();
      output.write('\n');
      finish();
    };
    const onEnd = () => settle(() => resolve(typed.trim()));
    // Raw mode hands over keystrokes unprocessed (and a paste as one chunk),
    // so line editing and Ctrl-C are ours to handle.
    const onData = (chunk: string) => {
      for (const key of chunk) {
        if (key === '\r' || key === '\n' || key === '\u0004') return onEnd();
        if (key === '\u0003') return settle(() => reject(new PromptAborted()));
        if (key === '\u007f' || key === '\b') typed = typed.slice(0, -1);
        else if (key >= ' ') typed += key;
      }
    };
    input.on('data', onData);
    input.on('end', onEnd);
  });
}
