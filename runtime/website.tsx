import { createRoot } from "react-dom/client";
import { Home } from "../app/home";
import { fetchPublicPage } from "../lib/fetch-public-page";
import { fetchPublicPageErrors } from "../config/texts/errors";
import { pageLocation, pageSearch } from "../content/archive";

const root = createRoot(document.getElementById("root")!);
const { page, id } = pageLocation(location.pathname);
const query = pageSearch(page, id, new URLSearchParams(location.search));

async function start() {
  window.removeEventListener("online", start);
  root.render(<main className="loading-house" role="status">正在打开小屋…</main>);
  try {
    const initial = await fetchPublicPage(query);
    document.title = initial.name;
    root.render(<Home initial={initial} page={page} day={id} search={query.toString()} live />);
  } catch {
    root.render(
      <main className="loading-house">
        <p role="alert">{fetchPublicPageErrors.unavailable}</p>
        <button type="button" onClick={start}>重新加载</button>
      </main>,
    );
    window.addEventListener("online", start, { once: true });
  }
}
void start();
