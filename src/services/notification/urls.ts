export function withoutTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function catalogueUrl(
  origin: string,
  pathname: string,
  params: Array<[string, string | undefined]> = []
): string {
  const base = withoutTrailingSlash(origin);
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (value) query.set(key, value);
  }
  const search = query.toString();
  if (!base) {
    return search ? `${pathname}?${search}` : pathname;
  }
  const url = new URL(`${base}${pathname}`);
  url.search = search;
  return url.toString();
}
