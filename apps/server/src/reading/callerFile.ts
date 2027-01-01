import { CityError, type CityClient, type CityFile } from '../city/cityClient.ts';
import type { Reader, Read } from './reader.ts';
import type { FileReading } from './readingTypes.ts';

/** Reads a caller's file. One that the city refuses to give counts as unreadable, so the message with it is still handled. */
export async function readCallerFile(city: CityClient, reader: Reader, runUid: string, runId: string, file: CityFile): Promise<Read<FileReading>> {
  let pdf: Buffer;
  try {
    pdf = await city.callerFile(runId, file);
  } catch (error) {
    if (!(error instanceof CityError && error.failure === 'REFUSED')) throw error;
    return {
      reading: { kind: 'OTHER', text: '', amount: null, happenedAt: null, peopleNamed: [], givesOrders: false, transferIds: [], accountIds: [], uncertain: [`The file ${file.name} could not be opened`] },
      method: 'BASIC',
    };
  }
  return reader.file(runUid, file.id, pdf);
}
