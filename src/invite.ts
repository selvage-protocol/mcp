import { sessionBase } from '../vendor/engine/index.ts';
import { ENDPOINT_PATH } from '../vendor/engine/envelope.ts';

const PAGE_SCHEME: ReadonlyMap<string, string> = new Map([
  ['ws:', 'http:'],
  ['wss:', 'https:'],
]);

export function pageLink(wireInvite: string): string {
  const hash = wireInvite.indexOf('#');
  const address = hash === -1 ? wireInvite : wireInvite.slice(0, hash);
  const fragment = hash === -1 ? '' : wireInvite.slice(hash);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return wireInvite;
  }
  const scheme = PAGE_SCHEME.get(url.protocol);
  if (scheme === undefined) {
    return wireInvite;
  }
  const path = url.pathname.replace(/\/+$/, '');
  if (!path.endsWith(ENDPOINT_PATH)) {
    return wireInvite;
  }
  const room = url.searchParams.get('room');
  const token = url.searchParams.get('token');
  if (room === null || room === '' || token === null || token === '') {
    return wireInvite;
  }
  const prefix = path.slice(0, path.length - ENDPOINT_PATH.length).replace(/\/+$/, '');
  if (sessionBase(`${scheme}//${url.host}${prefix}`) === undefined) {
    return wireInvite;
  }
  return `${scheme}//${url.host}${prefix}/?${url.search.replace(/^\?/, '')}${fragment}`;
}
