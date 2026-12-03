import { config } from '../config.js';

export interface ReaderBook {
  id: string;
  title: string;
  downloadUrl: string;
}

export async function fetchBooksFromReaderApi(ids: { shelfIds?: string[]; bookIds?: string[] }, bearerToken: string): Promise<ReaderBook[]> {
  const books: ReaderBook[] = [];
  for (const bookId of ids.bookIds ?? []) {
    const response = await fetch(`${config.READER_API_BASE_URL}/v1/books/${encodeURIComponent(bookId)}`, {
      headers: { Authorization: `Bearer ${bearerToken}`, Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Reader API book ${bookId} returned ${response.status}`);
    const body = await response.json() as { title?: string; downloadUrl?: string };
    books.push({ id: bookId, title: body.title ?? `Book ${bookId}`, downloadUrl: body.downloadUrl ?? '' });
  }
  // Shelf endpoint shape must be confirmed against the deployed Reader API OpenAPI contract.
  return books;
}
