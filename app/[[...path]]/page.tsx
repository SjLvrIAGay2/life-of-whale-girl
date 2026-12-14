import { notFound } from "next/navigation";
import { publicPage } from "../../lib/public-page";
import { pageExists, pageLocation, pageSearch } from "../../content/archive";
import { Home } from "../home";
export const dynamic = "force-dynamic";
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ path?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const location = pageLocation((await params).path ?? []);
  const { page, id } = location;
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) {
    const value = Array.isArray(v) ? v[0] : v;
    if (value !== undefined) search.set(k, value);
  }
  const q = pageSearch(page, id, search);
  const data = await publicPage(q);
  if (!pageExists(location, data)) notFound();
  return <Home key={page + "?" + q} initial={data} page={page} day={id} search={q.toString()} renderedAt={Date.now()} />;
}
