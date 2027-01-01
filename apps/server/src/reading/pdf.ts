import { spawn } from 'node:child_process';

/** With less text than this, a PDF is a scan whose only text may be a stamp or page number. */
const MIN_CHARACTERS = 80;

/** The text inside a PDF, or null for a scan or photo. Uses pdftotext from Poppler. */
export async function pdfText(pdf: Buffer): Promise<string | null> {
  const text = await new Promise<string>((resolve, reject) => {
    const program = spawn('pdftotext', ['-layout', '-', '-'], { timeout: 15_000 });
    const output: Buffer[] = [];
    program.stdout.on('data', (chunk) => output.push(chunk));
    program.on('error', reject);
    program.on('close', () => resolve(Buffer.concat(output).toString('utf8')));
    program.stdin.on('error', () => {}); // a broken PDF can make it stop reading early
    program.stdin.end(pdf);
  });
  return text.replace(/\s/g, '').length >= MIN_CHARACTERS ? text.trim() : null;
}
