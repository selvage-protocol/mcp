import { inviteQuery, parseInvite, sessionBase, sessionUrl } from '../../vendor/engine/index.ts';
import type { PeerInvite } from '../../vendor/engine/index.ts';

export interface AcceptedPageLink {
  readonly room: string;
  readonly token: string;
  readonly invite: PeerInvite;
}

export function clientAcceptsPageLink(text: string): AcceptedPageLink | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }
  const query = url.search.startsWith('?') ? url.search.slice(1) : url.search;
  const join = inviteQuery(query.replace(/\?/g, '&'));
  if (!join.ok || join.room === '' || join.token === '') {
    return undefined;
  }
  const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = sessionBase(`${scheme}//${url.host}${url.pathname.replace(/\/+$/, '')}`);
  if (base === undefined) {
    return undefined;
  }
  const read = parseInvite(`${sessionUrl(base, join.room, join.token)}${url.hash}`);
  if (!read.ok) {
    return undefined;
  }
  return { room: join.room, token: join.token, invite: read.invite };
}
