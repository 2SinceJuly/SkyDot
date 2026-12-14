import { APP_BASE } from '../../utils/url';
import { discardShareImages } from './share-images';

// A share belongs to this installed app and tab, independently of chat drafts.
const key = 'skydot:share-draft:' + APP_BASE;

export interface ShareDraft {
  owner: string | null;
  awaitingAuth: boolean;
  content: string;
  note: string;
  profile: string;
  imageShare?: string;
  selectedImages?: number[];
  imagesInitialized?: boolean;
  imageAttempted?: boolean;
  imageError?: string;
}

export function incomingShare(search: string): ShareDraft | null {
  const params = new URLSearchParams(search);
  const incomingId = params.get('imageShare');
  const imageShare =
    incomingId && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(incomingId)
      ? incomingId
      : undefined;
  const imageError = params.get('imageError') || undefined;
  const fields = ['title', 'text', 'url']
    .map((name) => params.get(name)?.trim())
    .filter((value): value is string => !!value);
  if (!fields.length && !imageShare && !imageError) return null;
  return {
    owner: null,
    awaitingAuth: false,
    content: [...new Set(fields)].join('\n\n'),
    note: '',
    profile: '',
    ...(imageShare ? { imageShare } : {}),
    ...(imageError ? { imageError } : {}),
  };
}

export function readShareDraft(): ShareDraft | null {
  try {
    const draft = JSON.parse(sessionStorage.getItem(key) || 'null');
    return draft &&
      (draft.owner === null || typeof draft.owner === 'string') &&
      typeof draft.awaitingAuth === 'boolean' &&
      typeof draft.content === 'string' &&
      typeof draft.note === 'string' &&
      typeof draft.profile === 'string'
      ? draft
      : null;
  } catch {
    return null;
  }
}

export function writeShareDraft(draft: ShareDraft | null): void {
  const previous = readShareDraft();
  if (previous?.imageShare && previous.imageShare !== draft?.imageShare)
    discardShareImages(previous.imageShare);
  if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
  else {
    try {
      sessionStorage.removeItem(key);
    } catch {
      /* Storage is unavailable. */
    }
  }
}

// Only a guard or API login challenge from the share page requests a return.
// Loading an unrelated deep link with a valid session must leave it alone.
export function awaitShareAuthentication() {
  const draft = readShareDraft();
  if (!draft || draft.awaitingAuth) return;
  try {
    writeShareDraft({ ...draft, awaitingAuth: true });
  } catch {
    /* A blocked store must not interrupt authentication. */
  }
}

// Bind a pending share as soon as an authenticated identity is known, including
// during mandatory setup and password changes before the review screen opens.
export function bindShareOwner(owner: string) {
  const draft = readShareDraft();
  if (!draft || draft.owner === owner) return;
  if (draft.owner !== null && draft.owner !== owner) {
    writeShareDraft(null);
    return;
  }
  try {
    writeShareDraft({ ...draft, owner });
  } catch {
    // Never retain an unbound share after a storage error during sign-in.
    writeShareDraft(null);
  }
}
