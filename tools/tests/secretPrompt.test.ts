import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PromptAborted, readSecret, type SecretInput } from '../src/secretPrompt';

function fakeTerminal() {
  const input = new PassThrough() as PassThrough & SecretInput;
  const rawModes: boolean[] = [];
  input.isTTY = true;
  input.setRawMode = raw => rawModes.push(raw);
  const output = new PassThrough();
  const shown = () => String(output.read() ?? '');
  return { input, output, rawModes, shown };
}

describe('readSecret', () => {
  it('reads a typed line on a terminal without echoing it', async () => {
    const { input, output, rawModes, shown } = fakeTerminal();

    const secret = readSecret(input, output, 'CEK: ');
    input.write('abx');
    input.write('\u007fc\r');

    expect(await secret).toBe('abc');
    expect(shown()).toBe('CEK: \n');
    expect(rawModes).toEqual([true, false]);
  });

  it('takes a pasted chunk and ignores what follows the line end', async () => {
    const { input, output } = fakeTerminal();

    const secret = readSecret(input, output, 'CEK: ');
    input.write('  pasted-key \nleftover');

    expect(await secret).toBe('pasted-key');
  });

  it('rejects on Ctrl-C and leaves the terminal out of raw mode', async () => {
    const { input, output, rawModes } = fakeTerminal();

    const secret = readSecret(input, output, 'CEK: ');
    input.write('ab\u0003');

    await expect(secret).rejects.toBeInstanceOf(PromptAborted);
    expect(rawModes).toEqual([true, false]);
  });

  it('reads the first line of piped input without prompting', async () => {
    const input = new PassThrough();
    const output = new PassThrough();

    const secret = readSecret(input, output, 'CEK: ');
    input.end('piped-key\nsecond line\n');

    expect(await secret).toBe('piped-key');
    expect(output.read()).toBeNull();
  });

  it('resolves to an empty string when piped input is empty', async () => {
    const input = new PassThrough();

    const secret = readSecret(input, new PassThrough(), 'CEK: ');
    input.end();

    expect(await secret).toBe('');
  });
});
