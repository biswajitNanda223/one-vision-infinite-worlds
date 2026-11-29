/** A stable, URL/header-safe user id from a display name. (Stand-in for real sign-in.) */
export function userIdFor(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return slug.length > 0 ? `usr_${slug.slice(0, 40)}` : "";
}
