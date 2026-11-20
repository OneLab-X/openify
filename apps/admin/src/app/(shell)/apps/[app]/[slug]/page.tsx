import { AppFrame } from "./AppFrame";

/** An installed app's admin page, embedded in an iframe with a short-lived signed session token. */
export default async function AppPage({ params }: { params: Promise<{ app: string; slug: string }> }) {
  const { app, slug } = await params;
  return <AppFrame app={app} slug={slug} />;
}
