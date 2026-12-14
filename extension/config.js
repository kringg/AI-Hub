// Your AI Hub server. If you change it, update host_permissions in manifest.json to match.
export const SERVER_ORIGIN = 'https://ai.kringg.com';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ALLOWED = new RegExp('^https://claude\\.ai/(chat/' + UUID + '|code/project/chan_[A-Za-z0-9]{10,64}|code/session_[A-Za-z0-9]{10,64}|project/' + UUID + ')$');

/** Navigation targets must be exact claude.ai conversation/project URLs. */
export function isAllowedDestination(url) {
  if (typeof url !== 'string' || !ALLOWED.test(url)) return false;
  try { return new URL(url).origin === 'https://claude.ai'; } catch { return false; }
}
