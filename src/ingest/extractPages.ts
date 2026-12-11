export interface Page {
  readonly pageNumber: number;
  readonly text: string;
  readonly source: 'text' | 'ocr';
}

export type ExtractPages = (pdf: Buffer) => Promise<Page[]>;

export class NotImplementedError extends Error {}

// Temporary: replaced in phase 8.
export const extractPages: ExtractPages = async () => {
  throw new NotImplementedError('PDF ingestion is not implemented');
};
