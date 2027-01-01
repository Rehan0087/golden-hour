import type { MessageReading } from '../reading/readingTypes.ts';

type Language = MessageReading['language'];

/** Banglish and English use Latin letters and digits only. The danda (।) may appear in any text. */
export function fitsLanguage(text: string, language: Language): boolean {
  const hasBangla = /[\u0985-\u09ff]/.test(text);
  return language === 'BANGLISH' || language === 'ENGLISH' ? !hasBangla : language === 'BANGLA' ? hasBangla : true;
}

/**
 * Lets the LLM write, checks the text in code, and lets it try once more if only the letters are wrong.
 * Null means that the text can't be used, for example because it contains something that isn't in the facts.
 */
export async function writeChecked(write: (reminder: string) => Promise<string | null>, language: Language, isSafe: (text: string) => boolean): Promise<string | null> {
  for (const reminder of ['', `\n\nImportant: the customer's language is ${language}. Use ${language === 'BANGLA' ? 'Bangla script' : 'Latin letters and digits only'}.`]) {
    const text = await write(reminder);
    if (text === null || !isSafe(text)) return null;
    if (fitsLanguage(text, language)) return text;
  }
  return null;
}
