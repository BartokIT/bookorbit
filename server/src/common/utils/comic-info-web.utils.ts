export type ComicInfoLinkProviderKey =
  'goodreadsId' | 'amazonId' | 'hardcoverId' | 'googleBooksId' | 'openLibraryId' | 'koboId' | 'comicvineId' | 'inducksId';

export interface ComicInfoProviderLink {
  key: ComicInfoLinkProviderKey;
  id: string;
}

const PROVIDER_LINK_PREFIXES: ReadonlyArray<[Exclude<ComicInfoLinkProviderKey, 'comicvineId' | 'inducksId'>, string]> = [
  ['goodreadsId', 'https://www.goodreads.com/book/show/'],
  ['amazonId', 'https://www.amazon.com/dp/'],
  ['hardcoverId', 'https://hardcover.app/books/'],
  ['googleBooksId', 'https://books.google.com/books?id='],
  ['openLibraryId', 'https://openlibrary.org/works/'],
  ['koboId', 'https://www.kobo.com/us/en/ebook/'],
];

// 4000- must start a path segment, otherwise a segment merely ending in it, such as "14000-777", matches too.
const COMIC_VINE_ISSUE_LINK = /comicvine\.gamespot\.com\/(?:[^\s]*\/)?4000-(\d+)/i;

function extractInducksIssueCode(link: string): string | null {
  try {
    const parsed = new URL(link);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'inducks.org' && !host.endsWith('.inducks.org')) return null;
    if (!parsed.pathname.toLowerCase().endsWith('/issue.php')) return null;
    const code = parsed.searchParams.get('c')?.trim();
    return code || null;
  } catch {
    return null;
  }
}

/** ComicInfo's Web element holds any number of links, separated by spaces. */
export function splitComicInfoWeb(web: string | null | undefined): string[] {
  return web?.split(/\s+/).filter(Boolean) ?? [];
}

/** The provider record a Web link names, or null for a link that is not one BookOrbit stores an id for. */
export function identifyComicInfoLink(link: string): ComicInfoProviderLink | null {
  const issueId = COMIC_VINE_ISSUE_LINK.exec(link)?.[1];
  if (issueId) return { key: 'comicvineId', id: issueId };

  const inducksId = extractInducksIssueCode(link);
  if (inducksId) return { key: 'inducksId', id: inducksId };

  for (const [key, prefix] of PROVIDER_LINK_PREFIXES) {
    if (link.startsWith(prefix) && link.length > prefix.length) return { key, id: link.slice(prefix.length) };
  }
  return null;
}
