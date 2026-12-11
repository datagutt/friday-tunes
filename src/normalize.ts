// Normalized keys decide when a Last.fm scrobble, a liked song and a
// playlist entry are the same song. Remasters, radio edits and featured
// artists collapse into one key. Remixes, live and acoustic versions stay
// separate because they sound different and themes may want one of them.

const FEATURING =
  /\s*[([]\s*(?:feat\.?|ft\.?|featuring|with)\s+[^)\]]*[)\]]/giu;
const TRAILING_FEATURING = /\s+(?:feat\.?|ft\.?|featuring)\s+.*$/iu;
const EDITION =
  /\s*(?:-\s+|[([]\s*)(?:\d{4}\s+)?(?:remaster(?:ed)?|re-?master(?:ed)?|radio edit|single version|album version|mono|stereo|explicit|clean)(?:\s+(?:version|edit|\d{4}))?(?:\s+\d{4})?\s*[)\]]?\s*$/iu;
const NON_WORD = /[^\p{L}\p{N}]+/gu;

const base = (value: string) => value.normalize('NFC').toLowerCase();

const squash = (value: string) => value.replace(NON_WORD, ' ').trim();

const stripEditions = (title: string) => {
  let result = title.replace(FEATURING, '');
  let previous: string;
  do {
    previous = result;
    result = result.replace(EDITION, '');
  } while (result !== previous);
  return result.replace(TRAILING_FEATURING, '').trim();
};

export const normalizeTitle = (title: string) =>
  squash(stripEditions(base(title)));

// The title as written, without remaster and featuring suffixes. Spotify
// search finds nothing for "My Sweet Lord - Remastered 2014" when its own
// title is "My Sweet Lord - 2014 Remaster", but finds both from the bare
// title.
export const searchTitle = (title: string) =>
  stripEditions(title.normalize('NFC'));

export const normalizeArtist = (name: string) => squash(base(name));

export const matchKey = (primaryArtist: string, title: string) =>
  `${normalizeArtist(primaryArtist)}::${normalizeTitle(title)}`;

const BRACKETED = /\s*[([][^)\]]*[)\]]/gu;
const DASH_SUFFIX = /\s+-\s+.*$/u;

// Looser than matchKey: covers, live versions and mixes of one song share
// it, so result lists can show them together. Titles that are nothing but
// a bracket keep their normalized form.
export const songKey = (title: string) =>
  squash(base(title).replace(BRACKETED, '').replace(DASH_SUFFIX, '')) ||
  normalizeTitle(title);
