import type { MessageReading } from '../reading/readingTypes.ts';

type Language = MessageReading['language'];

/** Banglish and English use Latin letters and digits only. The danda (।) may appear in any text. */
export function fitsLanguage(text: string, language: Language): boolean {
  const hasBangla = /[\u0985-\u09ff]/.test(text);
  return language === 'BANGLISH' || language === 'ENGLISH' ? !hasBangla : language === 'BANGLA' ? hasBangla : true;
}

/**
 * Lets the LLM write, checks the text in code, and lets it try once more with a targeted reminder
 * if the facts/privacy check or script check fails. Null means the fallback template should be sent.
 */
export async function writeChecked(write: (reminder: string) => Promise<string | null>, language: Language, isSafe: (text: string) => boolean): Promise<string | null> {
  let reminder = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = await write(reminder);
    if (text === null) return null;
    if (!isSafe(text)) {
      reminder = '\n\nImportant: use only the exact amounts, transfer ids and account ids given in the facts. Never name another person\'s account or add numbers.';
      continue;
    }
    if (fitsLanguage(text, language)) return text;
    reminder = `\n\nImportant: the customer's language is ${language}. Use ${language === 'BANGLA' ? 'Bangla script' : 'Latin letters and digits only'}.`;
  }
  return null;
}
