// Decisions behind the OAuth consent screen (agent connector sign-in).

/** Hosted Claude apps send every connector sign-in back to this host. */
const CLAUDE_HOST = "claude.ai";

function parse(uri) {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

export const redirectHost = (uri) => parse(uri)?.host || "an unreadable address";

/** Reasons to stop and look before approving. Empty when everything matches. */
export function consentWarnings(details, isAllowed) {
  const warnings = [];
  if (!isAllowed) {
    warnings.push("This client is on neither your agent list nor your Barracks list, so it will not be able to use any Mission Control tools.");
  }
  const url = parse(details.redirect_uri);
  if (url?.protocol !== "https:" || url.host !== CLAUDE_HOST) {
    warnings.push(
      `This sign-in goes to ${redirectHost(details.redirect_uri)}, not claude.ai over a secure connection. Deny it unless you set it up yourself.`
    );
  }
  return warnings;
}
